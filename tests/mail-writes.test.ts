import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID, createHash } from 'node:crypto'
import { simpleParser } from 'mailparser'
import type { ImapFlow } from 'imapflow'
import { authDb, digest } from '../server/lib/accounts'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount, setRequestAccountResolver } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { executeMailAction, undoMailAction, mailLocation } from '../server/lib/mail-actions'
import { recoverMovedMail } from '../server/lib/mail-recovery'
import { changeTags, listTags, selectionTags } from '../server/lib/tags'
import { mailIdentity } from '../server/lib/mail-identity'
import { processKeywords, reconcileRemoteLabels, keywordStatus } from '../server/lib/mail-keywords'
import { saveMailPreferences, mailPreferences } from '../server/lib/mail-preferences'
import { createDraft, replyFields } from '../server/lib/mail-draft-create'
import { saveDraft, getDraft, addDraftAttachment } from '../server/lib/mail-compose'
import { buildDraftMail } from '../server/lib/mail-mime'
import { queueSend, cancelSend, processOutbox, stopMailWorkers } from '../server/lib/mail-outbox'
import { normalizeScopes, requireMcpScope, readScopes } from '../server/lib/mcp-scopes'
import { validateAuthorization, issueCode, exchangeTokens } from '../server/lib/oauth'
const alice = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'writes-alice@example.test',
  password: 'test-only',
})
const bob = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'writes-bob@example.test',
  password: 'test-only',
})
const asAlice = alice.run
const boxes = ['INBOX', 'Archive', 'Trash', 'Junk', 'Sent', 'Drafts']
let ids: number[] = []
async function fixture() {
  await db().exec(
    "DELETE FROM mailboxes;DELETE FROM mail_actions;DELETE FROM mail_drafts;DELETE FROM mail_annotations;DELETE FROM work_items;DELETE FROM leases;DELETE FROM app_settings WHERE key='mail.preferences';",
  )
  for (const name of boxes) {
    await db()
      .prepare(
        'INSERT INTO mailboxes(mail_account_id,path,name,uid_validity,special_use,remote_count) VALUES(?,?,?,?,?,?)',
      )
      .run(
        await testMailAccountId(),
        name,
        name,
        '20',
        name === 'INBOX' ? null : '\\' + name,
        name === 'INBOX' ? 2 : 0,
      )
  }
  const box = (
    (await db().prepare("SELECT id FROM mailboxes WHERE path='INBOX'").get()) as {
      id: number
    }
  ).id
  ids = await Promise.all(
    [1, 2].map(async uid =>
      Number(
        (
          await db()
            .prepare(
              "INSERT INTO messages(mailbox_id,uid,message_id,subject,date,text,flags,content_hash,indexed_at) VALUES(?,?,?,'Fixture','2026-10-30','Body','[]',?,'now')",
            )
            .run(box, uid, `<fixture-${uid}@example.test>`, hash(`fixture-${uid}`))
        ).lastInsertRowid,
      ),
    ),
  )
  await db()
    .prepare(
      "INSERT INTO chunks(message_id,ordinal,text,content_hash) VALUES(?,0,'Preserved embedding input','chunk')",
    )
    .run(ids[0]!)
}
function fakeClient(
  options: {
    validity?: string
    targetValidity?: string
    lostMove?: boolean
    failUid?: number
    keywords?: boolean
    move?: boolean
  } = {},
) {
  let path = 'INBOX'
  let nextUid = 50
  const flags = new Map(boxes.map(name => [name, new Map<number, Set<string>>()]))
  flags.get('INBOX')!.set(1, new Set())
  flags.get('INBOX')!.set(2, new Set())
  const client = {
    capabilities: new Set([...(options.move === false ? [] : ['MOVE']), 'UIDPLUS']),
    mailbox: null as { uidValidity: bigint; permanentFlags: Set<string> } | null,
    connect: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    close: vi.fn(),
    status: vi.fn(async () => ({ uidValidity: BigInt(options.targetValidity || '20') })),
    getMailboxLock: vi.fn(async (name: string, selection: { readOnly: boolean }) => {
      expect(selection.readOnly).toBe(false)
      path = name
      client.mailbox = {
        uidValidity: BigInt(options.validity || '20'),
        permanentFlags: new Set(options.keywords === false ? [] : ['\\*']),
      }
      return { release: vi.fn() }
    }),
    fetchOne: vi.fn(async (uid: number, _query: unknown, settings: { uid: boolean }) => {
      expect(settings.uid).toBe(true)
      if (options.failUid === uid) return false
      const set = flags.get(path)?.get(uid)
      return set ? { uid, flags: new Set(set) } : false
    }),
    messageFlagsAdd: vi.fn(async (uid: number, add: string[], settings: { uid: boolean }) => {
      expect(settings.uid).toBe(true)
      add.forEach(flag => flags.get(path)!.get(uid)!.add(flag))
      return true
    }),
    messageFlagsRemove: vi.fn(async (uid: number, remove: string[], settings: { uid: boolean }) => {
      expect(settings.uid).toBe(true)
      remove.forEach(flag => flags.get(path)!.get(uid)!.delete(flag))
      return true
    }),
    messageMove: vi.fn(async (uid: number, target: string, settings: { uid: boolean }) => {
      expect(settings.uid).toBe(true)
      const set = flags.get(path)!.get(uid)!
      flags.get(path)!.delete(uid)
      flags.get(target)!.set(++nextUid, set)
      if (options.lostMove) throw new Error('Response connection lost')
      return { uidMap: new Map([[uid, nextUid]]), uidValidity: 20n }
    }),
  }
  return { client: client as unknown as ImapFlow, flags, spies: client }
}
beforeEach(async () => {
  await asAlice(fixture)
  const aliceIds = ids
  await withAccount(bob.id, fixture)
  ids = aliceIds
})
afterEach(() => {
  stopMailWorkers()
  setRequestAccountResolver(undefined)
})
afterAll(async () => {
  for (const account of [alice, bob]) {
    await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  }
})
describe('UID-safe mail actions', () => {
  it('acknowledges read state, preserves other flags, deduplicates and undoes', async () =>
    await asAlice(async () => {
      const { client, flags, spies } = fakeClient()
      flags.get('INBOX')!.get(1)!.add('OtherClient')
      const input = { action: 'read' as const, messageIds: [ids[0]!], requestId: randomUUID() }
      const result = await executeMailAction(input, () => client)
      expect(result.state).toBe('done')
      expect(JSON.parse((await mailLocation(ids[0]!)).flags)).toEqual(['OtherClient', '\\Seen'])
      expect((await executeMailAction(input, () => client)).id).toBe(result.id)
      expect(spies.messageFlagsAdd).toHaveBeenCalledTimes(1)
      await expect(executeMailAction({ ...input, action: 'unread' }, () => client)).rejects.toThrow(
        'different action',
      )
      await undoMailAction(result.id, randomUUID(), () => client)
      expect(JSON.parse((await mailLocation(ids[0]!)).flags)).toEqual(['OtherClient'])
    }))
  it('keeps local IDs and chunk rows when moving and restoring mail', async () =>
    await asAlice(async () => {
      const { client } = fakeClient()
      const chunk = await db().prepare('SELECT id FROM chunks WHERE message_id=?').get(ids[0]!)
      const result = await executeMailAction(
        { action: 'archive', messageIds: [ids[0]!], requestId: randomUUID() },
        () => client,
      )
      expect(result.state).toBe('done')
      expect((await mailLocation(ids[0]!)).path).toBe('Archive')
      expect((await mailLocation(ids[0]!)).uid).toBe(51)
      expect(await db().prepare('SELECT id FROM chunks WHERE message_id=?').get(ids[0]!)).toEqual(chunk)
      await undoMailAction(result.id, randomUUID(), () => client)
      expect((await mailLocation(ids[0]!)).path).toBe('INBOX')
    }))
  it('checks remote flags again before undoing over another client', async () =>
    await asAlice(async () => {
      const { client, flags, spies } = fakeClient()
      const result = await executeMailAction(
        { action: 'read', messageIds: [ids[0]!], requestId: randomUUID() },
        () => client,
      )
      flags.get('INBOX')!.get(1)!.add('NewRemoteKeyword')
      const undone = await undoMailAction(result.id, randomUUID(), () => client)
      expect('results' in undone && undone.results[0]?.state).toBe('failed')
      expect(spies.messageFlagsRemove).not.toHaveBeenCalled()
    }))
  it('refuses stale source and target UIDVALIDITY and unsafe fallback moves', async () =>
    await asAlice(async () => {
      for (const options of [{ validity: '99' }, { targetValidity: '99' }, { move: false }]) {
        const { client, spies } = fakeClient(options)
        const result = await executeMailAction(
          { action: 'archive', messageIds: [ids[0]!], requestId: randomUUID() },
          () => client,
        )
        expect(result.state).toBe('failed')
        expect(spies.messageMove).not.toHaveBeenCalled()
        expect((await mailLocation(ids[0]!)).path).toBe('INBOX')
      }
    }))
  it('reports partial success and refuses to undo over newer changes', async () =>
    await asAlice(async () => {
      const { client } = fakeClient({ failUid: 2 })
      const result = await executeMailAction(
        { action: 'flag', messageIds: ids, requestId: randomUUID() },
        () => client,
      )
      expect(result.state).toBe('partial')
      expect(result.changes).toHaveLength(1)
      expect(result.failures).toHaveLength(1)
      await db().prepare("UPDATE messages SET flags='[]' WHERE id=?").run(ids[0]!)
      await expect(undoMailAction(result.id, randomUUID(), () => client)).rejects.toThrow('changed since')
    }))
  it('reconciles an acknowledged-by-server move whose response was lost', async () =>
    await asAlice(async () => {
      const { client } = fakeClient({ lostMove: true })
      const result = await executeMailAction(
        { action: 'archive', messageIds: [ids[0]!], requestId: randomUUID() },
        () => client,
      )
      expect(result.state).toBe('uncertain')
      const box = (await db().prepare("SELECT id FROM mailboxes WHERE path='Archive'").get()) as {
        id: number
      }
      expect(
        await recoverMovedMail('Archive', box.id, 51, '<fixture-1@example.test>', hash('fixture-1'), []),
      ).toBe(ids[0])
      expect((await mailLocation(ids[0]!)).path).toBe('Archive')
      expect(await db().prepare('SELECT state FROM mail_actions WHERE id=?').get(result.id)).toEqual({
        state: 'done',
      })
    }))
  it('rejects IDs and destinations outside the authenticated index before connecting', async () =>
    await asAlice(async () => {
      const { client, spies } = fakeClient()
      await expect(
        executeMailAction({ action: 'read', messageIds: [987654], requestId: randomUUID() }, () => client),
      ).rejects.toThrow('no longer exists')
      await expect(
        executeMailAction(
          { action: 'move', folder: 'OtherAccount/Private', messageIds: [ids[0]!], requestId: randomUUID() },
          () => client,
        ),
      ).rejects.toThrow('selectable')
      expect(spies.connect).not.toHaveBeenCalled()
    }))
})
describe('IMAP label reconciliation', () => {
  it('mirrors manual labels, keeps unrelated keywords and imports known remote removals', async () =>
    await asAlice(async () => {
      const tag = (await listTags())[0]!
      const identity = await mailIdentity(ids[0]!)
      const { client, flags } = fakeClient()
      flags.get('INBOX')!.get(1)!.add('ExternalLabel')
      await changeTags({ tagId: tag.id, messageIds: [ids[0]!], action: 'apply' })
      expect((await keywordStatus()).pending).toBe(1)
      await processKeywords(() => client)
      expect((await keywordStatus()).pending).toBe(0)
      const keyword = (
        (await db().prepare('SELECT imap_keyword FROM mail_tags WHERE id=?').get(tag.id)) as {
          imap_keyword: string
        }
      ).imap_keyword
      expect(flags.get('INBOX')!.get(1)!.has(keyword)).toBe(true)
      expect(flags.get('INBOX')!.get(1)!.has('ExternalLabel')).toBe(true)
      await reconcileRemoteLabels(ids[0]!, ['ExternalLabel'])
      expect(
        await db()
          .prepare('SELECT state FROM mail_annotations WHERE identity=? AND tag_id=?')
          .get(identity, tag.id),
      ).toEqual({ state: 'rejected' })
      expect((await keywordStatus()).pending).toBe(0)
    }))
  it('keeps queued local choices authoritative and exposes mixed selections', async () =>
    await asAlice(async () => {
      const tag = (await listTags())[0]!
      await changeTags({ tagId: tag.id, messageIds: [ids[0]!], action: 'apply' })
      await reconcileRemoteLabels(ids[0]!, [])
      expect((await selectionTags(ids)).tags.find(row => row.id === tag.id)?.selected).toBe(1)
      expect(
        await withAccount(bob.id, async () => {
          const ownIds = (
            await db().prepare('SELECT id FROM messages ORDER BY id').all<{ id: number }>()
          ).map(row => row.id)
          return (await selectionTags(ownIds)).tags.find(row => row.name === tag.name)?.selected
        }),
      ).toBe(0)
    }))
  it('retains failures for retry when the server rejects keywords', async () =>
    await asAlice(async () => {
      await changeTags({ tagId: (await listTags())[0]!.id, messageIds: [ids[0]!], action: 'apply' })
      await processKeywords(() => fakeClient({ keywords: false }).client)
      expect((await keywordStatus()).pending).toBe(1)
      expect((await keywordStatus()).errors).toHaveLength(1)
    }))
})
describe('Drafts and an at-most-once Outbox', () => {
  it('lets exactly one simultaneous edit or send claim a reviewed revision', async () =>
    asAlice(async () => {
      const draft = await createDraft()
      const content = {
        id: draft.id,
        revision: draft.revision,
        to: ['synthetic@example.test'],
        cc: [],
        bcc: [],
        subject: 'Reviewed',
        text: 'Local fixture',
        attachmentIds: [],
        references: [],
      }
      const saved = await saveDraft(content)
      const result = await Promise.allSettled([
        saveDraft({ ...content, revision: saved.revision, subject: 'Edited' }),
        queueSend(saved.id, saved.revision),
      ])
      expect(result.filter(item => item.status === 'fulfilled')).toHaveLength(1)
      expect(result.find(item => item.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } })
      const final = await getDraft(saved.id)
      if (final.state === 'queued') expect(final.subject).toBe('Reviewed')
      else expect(final).toMatchObject({ state: 'draft', subject: 'Edited', revision: saved.revision + 1 })
    }))
  it('saves with optimistic revisions and isolates attachments between accounts', async () =>
    await asAlice(async () => {
      const draft = await createDraft()
      const file = await addDraftAttachment(
        draft.id,
        '../receipt.txt',
        'text/plain',
        Buffer.from('Receipt data'),
      )
      const updated = await saveDraft({
        id: draft.id,
        revision: draft.revision,
        to: ['to@example.test'],
        cc: [],
        bcc: ['hidden@example.test'],
        subject: 'Receipt',
        text: 'Body',
        attachmentIds: [file.id],
        references: [],
      })
      expect(updated.revision).toBe(draft.revision + 1)
      await expect(async () => await saveDraft({ ...updated, revision: draft.revision })).rejects.toThrow()
      const outbound = await simpleParser(await buildDraftMail(draft.id))
      expect(outbound.bcc).toBeUndefined()
      expect(outbound.attachments[0]!.filename).toBe('receipt.txt')
      const privateCopy = await simpleParser(await buildDraftMail(draft.id, true))
      expect(
        Array.isArray(privateCopy.bcc)
          ? privateCopy.bcc.map(value => value.text).join(', ')
          : privateCopy.bcc?.text,
      ).toContain('hidden@example.test')
      await expect(
        async () => await withAccount(bob.id, async () => await getDraft(draft.id)),
      ).rejects.toThrow('not found')
      const bobDraft = await withAccount(bob.id, async () => await createDraft())
      await expect(
        async () =>
          await withAccount(
            bob.id,
            async () =>
              await saveDraft({
                id: bobDraft.id,
                revision: bobDraft.revision,
                to: [],
                cc: [],
                bcc: [],
                subject: '',
                text: '',
                attachmentIds: [file.id],
                references: [],
              }),
          ),
      ).rejects.toThrow('does not belong')
    }))
  it('deduplicates replies, excludes self and preserves threading', async () => {
    const parsed = await simpleParser(
      'From: Author <author@example.test>\r\nReply-To: replies@example.test\r\nTo: writes-alice@example.test, other@example.test\r\nCc: OTHER@example.test, third@example.test\r\nSubject: Update\r\nMessage-ID: <original@example.test>\r\nReferences: <parent@example.test>\r\n\r\nOriginal body',
    )
    const fields = replyFields(parsed, 'reply-all', alice.email)
    expect(fields.to).toEqual(['replies@example.test', 'other@example.test'])
    expect(fields.cc).toEqual(['third@example.test'])
    expect(fields.references).toEqual(['<parent@example.test>', '<original@example.test>'])
    expect(fields.inReplyTo).toBe('<original@example.test>')
    expect(fields.text).toContain('> Original body')
    expect(replyFields(parsed, 'forward', alice.email).inReplyTo).toBeUndefined()
  })
  it('allows cancellation during the send delay and never submits twice', async () =>
    await asAlice(async () => {
      const draft = await createDraft()
      const updated = await saveDraft({
        id: draft.id,
        revision: draft.revision,
        to: ['recipient@example.test'],
        cc: [],
        bcc: [],
        subject: 'Outbox fixture',
        text: 'No real email',
        attachmentIds: [],
        references: [],
      })
      expect((await queueSend(draft.id, updated.revision)).state).toBe('queued')
      expect((await cancelSend(draft.id)).state).toBe('draft')
      await queueSend(draft.id, updated.revision)
      await db().prepare('UPDATE mail_drafts SET send_at=0,remote_revision=revision WHERE id=?').run(draft.id)
      const send = vi.fn(async () => {})
      const file = vi.fn(async () => {})
      await processOutbox(send, file)
      await processOutbox(send, file)
      expect(send).toHaveBeenCalledTimes(1)
      expect(file).toHaveBeenCalledTimes(1)
      expect((await getDraft(draft.id)).state).toBe('sent')
      expect((await queueSend(draft.id, updated.revision)).state).toBe('sent')
      await expect(async () => await cancelSend(draft.id)).rejects.toThrow('already started')
    }))
  it('never retries uncertain submission but retries filing without resending', async () =>
    await asAlice(async () => {
      const draft = await createDraft()
      const data = await saveDraft({
        id: draft.id,
        revision: draft.revision,
        to: ['recipient@example.test'],
        cc: [],
        bcc: [],
        subject: '',
        text: '',
        attachmentIds: [],
        references: [],
      })
      await queueSend(draft.id, data.revision)
      await db().prepare('UPDATE mail_drafts SET send_at=0,remote_revision=revision WHERE id=?').run(draft.id)
      const send = vi.fn(async () => {
        throw Object.assign(new Error('Socket lost after DATA'), { command: 'DATA' })
      })
      await processOutbox(send, async () => {})
      await processOutbox(send, async () => {})
      expect(send).toHaveBeenCalledTimes(1)
      expect((await getDraft(draft.id)).state).toBe('uncertain')
      await db().prepare("UPDATE mail_drafts SET state='sent-unfiled' WHERE id=?").run(draft.id)
      const file = vi
        .fn()
        .mockRejectedValueOnce(new Error('Sent temporarily unavailable'))
        .mockResolvedValue(undefined)
      await processOutbox(send, file)
      expect((await getDraft(draft.id)).state).toBe('sent-unfiled')
      await processOutbox(send, file)
      expect(send).toHaveBeenCalledTimes(1)
      expect(file).toHaveBeenCalledTimes(2)
      expect((await getDraft(draft.id)).state).toBe('sent')
    }))
  it('recovers interrupted submission as uncertain and returns definite refusal to an editable draft', async () =>
    await asAlice(async () => {
      const draft = await createDraft()
      await db()
        .prepare("UPDATE mail_drafts SET state='sending',remote_revision=revision WHERE id=?")
        .run(draft.id)
      const send = vi.fn(async () => {})
      await processOutbox(send, async () => {})
      expect(send).not.toHaveBeenCalled()
      expect((await getDraft(draft.id)).state).toBe('uncertain')
      await db().prepare("UPDATE mail_drafts SET state='queued',send_at=0 WHERE id=?").run(draft.id)
      await processOutbox(
        async () => {
          throw Object.assign(new Error('Recipient rejected'), { responseCode: 550, command: 'RCPT TO' })
        },
        async () => {},
      )
      expect((await getDraft(draft.id)).state).toBe('draft')
    }))
  it('treats a generic CONN socket failure as uncertain even after possible acceptance', async () =>
    await asAlice(async () => {
      const draft = await createDraft()
      await db()
        .prepare("UPDATE mail_drafts SET state='queued',send_at=0,remote_revision=revision WHERE id=?")
        .run(draft.id)
      const send = vi.fn(async () => {
        throw Object.assign(new Error('Connection closed unexpectedly'), {
          command: 'CONN',
          code: 'ECONNECTION',
        })
      })
      await processOutbox(send, async () => {})
      await processOutbox(send, async () => {})
      expect((await getDraft(draft.id)).state).toBe('uncertain')
      expect(send).toHaveBeenCalledTimes(1)
    }))
})
describe('MCP scopes', () => {
  it('defaults legacy grants to reads and enforces each write permission', () => {
    expect(normalizeScopes(undefined).split(' ').sort()).toEqual([...readScopes].sort())
    expect(() => normalizeScopes('')).toThrow()
    expect(() => normalizeScopes('admin')).toThrow('Unsupported')
    setRequestAccountResolver(() => ({ accountId: alice.id, mcpScopes: ['mail.read'] }))
    expect(() => requireMcpScope('mail.read')).not.toThrow()
    expect(() => requireMcpScope('mail.write')).toThrow('mail.write')
    expect(() => requireMcpScope('mail.send')).toThrow('mail.send')
    setRequestAccountResolver(() => ({ accountId: alice.id, mcpScopes: ['mail.read', 'mail.write'] }))
    expect(() => requireMcpScope('mail.write')).not.toThrow()
    expect(() => requireMcpScope('mail.send')).toThrow('mail.send')
  })
  it('keeps precisely the granted permissions through refresh rotation', async () => {
    const client = randomUUID()
    const verifier = 'v'.repeat(64)
    const redirect = 'http://localhost:12345/callback'
    await authDb()
      .prepare('INSERT INTO oauth_clients VALUES(?,?,?,?)')
      .run(client, 'Write scope fixture', JSON.stringify([redirect]), Date.now())
    const code = new URL(
      await issueCode(
        await validateAuthorization({
          client_id: client,
          redirect_uri: redirect,
          response_type: 'code',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
          scope: 'mail.read mail.write',
        }),
        alice.id,
      ),
    ).searchParams.get('code')
    const first = await exchangeTokens({
      grant_type: 'authorization_code',
      client_id: client,
      redirect_uri: redirect,
      code,
      code_verifier: verifier,
    })
    await expect(
      async () =>
        await exchangeTokens({
          grant_type: 'refresh_token',
          client_id: client,
          refresh_token: first.refresh_token,
          scope: 'mail.send',
        }),
    ).rejects.toThrow('invalid_scope')
    const next = await exchangeTokens({
      grant_type: 'refresh_token',
      client_id: client,
      refresh_token: first.refresh_token,
    })
    expect(next.scope).toBe('mail.read mail.write')
    expect(
      await authDb()
        .prepare('SELECT scopes FROM oauth_tokens WHERE token_hash=?')
        .get(digest(next.access_token)),
    ).toEqual({ scopes: 'mail.read mail.write' })
    await expect(
      async () =>
        await exchangeTokens({
          grant_type: 'refresh_token',
          client_id: client,
          refresh_token: first.refresh_token,
        }),
    ).rejects.toThrow('invalid_grant')
  })
  it('isolates per-user reading and SMTP preferences', async () =>
    await asAlice(async () => {
      await saveMailPreferences({ ...(await mailPreferences()), markReadDelay: null, sendDelay: 20 })
      expect((await mailPreferences()).markReadDelay).toBeNull()
      expect(await withAccount(bob.id, async () => (await mailPreferences()).markReadDelay)).toBe(3)
      await expect(
        async () =>
          await saveMailPreferences({
            ...(await mailPreferences()),
            folders: { ...(await mailPreferences()).folders, trash: 'Missing' },
          }),
      ).rejects.toThrow('selectable')
    }))
})
