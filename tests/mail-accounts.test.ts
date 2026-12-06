import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ImapFlow } from 'imapflow'
import { createTestAccount } from './helpers/accounts'
import { setRequestAccountResolver } from '../server/lib/account-context'
import { db, hash, withLease } from '../server/lib/db'
import {
  createMailAccount,
  deleteMailAccount,
  updateMailAccount,
  accountForMessage,
  getMailAccount,
  listMailAccounts,
  mailCredentials,
  withMailAccount,
  type MailAccount,
} from '../server/lib/mail-accounts'
import {
  editMailAccount,
  addMailAccount,
  mailAccountSummaries,
  makeDefaultMailAccount,
} from '../server/lib/mail-account-settings'
import * as mail from '../server/lib/mail'
import { createDraft } from '../server/lib/mail-draft-create'
import { moveDraftToAccount, discardDraft, syncDraft } from '../server/lib/mail-draft-sync'
import { processOutbox, queueSend } from '../server/lib/mail-outbox'
import { saveDraft } from '../server/lib/mail-compose'
import { smtpCredentials } from '../server/lib/connections'
import { mailFolder } from '../server/lib/mail-preferences'
import { mailRoleGroups, roleMailboxIds } from '../server/lib/mail-collections'
import { classificationEligibility } from '../server/lib/mail-classification-scope'
import { executeMailAction, mailLocation, undoMailAction } from '../server/lib/mail-actions'
import mailSearchTool from '../server/mcp/tools/mail-search'
import mailFoldersTool from '../server/mcp/tools/mail-folders'
import mailDraftCreateTool from '../server/mcp/tools/mail-draft-create'

vi.mock('@nuxtjs/mcp-toolkit/server', () => ({ defineMcpTool: (definition: unknown) => definition }))
const call = async <T>(tool: unknown, input: Record<string, unknown>) =>
  (
    (await (tool as { handler: (input: unknown) => Promise<unknown> }).handler(input)) as {
      structuredContent: T
    }
  ).structuredContent

const user = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'two-mailboxes@example.test',
  password: 'first-password',
})
const asUser = user.run
let work: MailAccount
let home: MailAccount
const inbox: Record<number, number> = {}
const archive: Record<number, number> = {}
const messages: Record<number, number> = {}

beforeAll(async () =>
  asUser(async () => {
    work = (await listMailAccounts())[0]!
    home = await createMailAccount({
      label: 'Home',
      email: 'me@home.test',
      host: 'imap.home.test',
      port: 993,
      security: 'tls',
      user: 'me@home.test',
      password: 'second-password',
      folders: { archive: 'Saved' },
    })
    // Both accounts have an INBOX; their archives differ: a special-use flag, and a chosen folder.
    for (const [account, archivePath, special] of [
      [work, 'Archive', '\\Archive'],
      [home, 'Saved', null],
    ] as const) {
      const insert = async (path: string, flag: string | null) =>
        Number(
          (
            await db()
              .prepare(
                'INSERT INTO mailboxes(mail_account_id,path,name,uid_validity,special_use) VALUES(?,?,?,?,?)',
              )
              .run(account!.id, path, path, '7', flag)
          ).lastInsertRowid,
        )
      inbox[account!.id] = await insert('INBOX', null)
      archive[account!.id] = await insert(archivePath, special)
      messages[account!.id] = Number(
        (
          await db()
            .prepare(
              "INSERT INTO messages(mailbox_id,uid,subject,date,flags,content_hash,indexed_at) VALUES(?,1,'Hello','2026-11-01','[]',?,'now')",
            )
            .run(inbox[account!.id]!, hash(`message-${account!.id}`))
        ).lastInsertRowid,
      )
    }
  }),
)

describe('several mail accounts', () => {
  it('resolves logins and special folders within each account', async () =>
    asUser(async () => {
      expect((await withMailAccount(work, mailCredentials)).user).toBe('two-mailboxes@example.test')
      expect((await withMailAccount(home, mailCredentials)).password).toBe('second-password')
      expect(await withMailAccount(work, async () => await mailFolder('archive'))).toBe('Archive')
      expect(await withMailAccount(home, async () => await mailFolder('archive'))).toBe('Saved')
      const unified = (await mailRoleGroups()).find(group => group.role === 'archive')!
      expect(unified.paths.sort()).toEqual(['Archive', 'Saved'])
    }))

  it('chooses a root alias for writes in each service and rejects a missing override', async () =>
    asUser(async () => {
      for (const account of [work, home]) {
        for (const path of ['Projects/Sent Items', 'Sent Mail', 'Sent Items']) {
          await db()
            .prepare('INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,?,?)')
            .run(account.id, path, path)
        }
        expect(await withMailAccount(account, () => mailFolder('sent'))).toBe('Sent Items')
        const group = (await mailRoleGroups(undefined, account.id)).find(group => group.role === 'sent')
        expect(group).toMatchObject({ path: 'Sent Items', paths: ['Sent Items', 'Sent Mail'] })
      }
      await expect(
        withMailAccount({ ...home, folders: { sent: 'Missing' } }, () => mailFolder('sent')),
      ).rejects.toMatchObject({ statusCode: 409 })
    }))

  it('reads and marks the original on its own connection when filing an alternate-sender reply', async () =>
    asUser(async () => {
      const answered: number[] = []
      const fetched: number[] = []
      const append = vi.fn(async () => true)
      const open = vi.spyOn(mail, 'imapClient').mockImplementation(async () => {
        const account = (await mailCredentials()).user === home.user ? home : work
        return {
          connect: async () => {},
          logout: async () => {},
          mailbox: { uidValidity: 7n },
          getMailboxLock: async () => ({ release() {} }),
          search: async () => [],
          append,
          fetchOne: async (_uid: number, query: { source?: boolean }) => {
            if (query.source) fetched.push(account.id)
            return {
              flags: new Set<string>(),
              source: Buffer.from(
                'From: original@example.test\r\nMessage-ID: <original@example.test>\r\nSubject: Original\r\n\r\nText',
              ),
            }
          },
          messageFlagsAdd: async () => {
            answered.push(account.id)
            return true
          },
        } as unknown as ImapFlow
      })
      const sync = vi.spyOn(mail, 'syncMailbox').mockResolvedValue({ skipped: true })
      try {
        const draft = await createDraft('reply', messages[work.id], undefined, home.id)
        await db().prepare("UPDATE mail_drafts SET state='sent-unfiled' WHERE id=?").run(draft.id)
        await processOutbox()
        expect(fetched).toEqual([work.id])
        expect(append).toHaveBeenCalled()
        expect(answered).toEqual([work.id])
      } finally {
        open.mockRestore()
        sync.mockRestore()
      }
    }))

  it('archives a mixed selection through each account, into each account’s own archive', async () =>
    asUser(async () => {
      const connections: string[] = []
      const makeClient = async () => {
        connections.push((await mailCredentials()).user)
        const client = {
          capabilities: new Set(['MOVE', 'UIDPLUS']),
          mailbox: null as unknown,
          connect: vi.fn(async () => {}),
          logout: vi.fn(async () => {}),
          close: vi.fn(),
          status: vi.fn(async () => ({ uidValidity: 7n })),
          getMailboxLock: vi.fn(async () => {
            client.mailbox = { uidValidity: 7n, permanentFlags: new Set() }
            return { release: vi.fn() }
          }),
          fetchOne: vi.fn(async (uid: number) => ({ uid, flags: new Set() })),
          messageMove: vi.fn(async (uid: number) => ({ uidMap: new Map([[uid, 40]]), uidValidity: 7n })),
        }
        return client as unknown as ImapFlow
      }
      const result = await executeMailAction(
        {
          action: 'archive',
          messageIds: [messages[work.id]!, messages[home.id]!],
          requestId: crypto.randomUUID(),
        },
        makeClient,
      )
      expect(result.state).toBe('done')
      expect(connections.sort()).toEqual(['me@home.test', 'two-mailboxes@example.test'])
      const location = async (id: number) =>
        (await db().prepare('SELECT mailbox_id FROM messages WHERE id=?').one<{ mailbox_id: number }>(id))
          .mailbox_id
      expect(await location(messages[work.id]!)).toBe(archive[work.id])
      expect(await location(messages[home.id]!)).toBe(archive[home.id])
    }))

  it('keeps special mailboxes to their own account when folder names overlap', async () =>
    asUser(async () => {
      // Work has an ordinary folder called Saved, which is Home's archive.
      const saved = Number(
        (
          await db()
            .prepare('INSERT INTO mailboxes(mail_account_id,path,name,uid_validity) VALUES(?,?,?,?)')
            .run(work.id, 'Saved', 'Saved', '7')
        ).lastInsertRowid,
      )
      expect((await roleMailboxIds('archive')).sort()).toEqual([archive[work.id]!, archive[home.id]!].sort())
      expect(await roleMailboxIds('archive', home.id)).toEqual([archive[home.id]])
      const eligible = await classificationEligibility()
      expect(eligible.params).not.toContain(saved)
    }))

  it('uses each mail account’s delimiter when excluding Junk descendants from classification', async () =>
    asUser(async () => {
      const roots: number[] = []
      const children: number[] = []
      for (const [account, delimiter] of [
        [work, '/'],
        [home, '.'],
      ] as const) {
        await withMailAccount(account, async () => {
          for (const path of ['Junk', `Junk${delimiter}Quarantine`]) {
            const row = await db()
              .prepare(
                'INSERT INTO mailboxes(mail_account_id,path,name,delimiter,special_use) VALUES(?,?,?,?,?) RETURNING id',
              )
              .one<{ id: number }>(account.id, path, path, delimiter, path === 'Junk' ? '\\Junk' : null)
            ;(path === 'Junk' ? roots : children).push(row.id)
          }
        })
      }
      const eligible = await classificationEligibility()
      expect(eligible.params).toEqual(expect.arrayContaining([...roots, ...children]))
    }))

  it('keeps independent service edits made from the same snapshot', async () =>
    asUser(async () => {
      await Promise.all([
        updateMailAccount(home, { label: 'Parallel' }),
        updateMailAccount(home, { password: 'rotated' }),
      ])
      expect(await getMailAccount(home.id)).toMatchObject({ label: 'Parallel', password: 'rotated' })
      await updateMailAccount(home, { password: home.password, label: home.label })
    }))
  it('leaves neither a partial edit nor a new service when SMTP validation fails', async () =>
    asUser(async () => {
      const input = {
        provider: 'imap' as const,
        label: 'Unsaved',
        email: home.email,
        server: home.host,
        user: home.user,
        smtp: {
          host: 'smtp.example.test',
          port: 465,
          security: 'tls' as const,
          user: '',
          useMailCredentials: false,
        },
      }
      await expect(editMailAccount(home.id, input)).rejects.toThrow(/SMTP username/)
      expect((await getMailAccount(home.id)).label).toBe(home.label)
      const verify = vi.spyOn(mail, 'verifyMailLogin').mockResolvedValue(true)
      try {
        await expect(
          addMailAccount({ ...input, user: 'partial@example.test', password: 'fixture' }),
        ).rejects.toThrow(/SMTP username/)
        expect((await listMailAccounts()).map(account => account.id)).toEqual([work.id, home.id])
      } finally {
        verify.mockRestore()
      }
    }))

  it('renames an account without re-checking its login, and never shows a password', async () =>
    asUser(async () => {
      const renamed = await editMailAccount(home.id, {
        provider: 'imap',
        label: 'Family',
        email: 'me@home.test',
        server: 'imap.home.test',
        port: 993,
        security: 'tls',
        user: 'me@home.test',
      })
      expect(renamed.label).toBe('Family')
      expect((await withMailAccount(await getMailAccount(home.id), mailCredentials)).password).toBe(
        'second-password',
      )
      expect(JSON.stringify(await mailAccountSummaries())).not.toContain('second-password')
      // The outgoing server belongs to the account, with its own login when it needs one.
      const edited = await editMailAccount(home.id, {
        provider: 'imap',
        label: 'Family',
        email: 'me@home.test',
        server: 'imap.home.test',
        port: 993,
        security: 'tls',
        user: 'me@home.test',
        smtp: {
          host: 'smtp.home.test',
          port: 587,
          security: 'starttls',
          useMailCredentials: false,
          user: 'sender@home.test',
          password: 'smtp-password',
        },
      })
      expect(edited.smtp).toMatchObject({
        host: 'smtp.home.test',
        user: 'sender@home.test',
        hasPassword: true,
      })
      expect(await withMailAccount(await getMailAccount(home.id), smtpCredentials)).toMatchObject({
        password: 'smtp-password',
      })
      expect((await withMailAccount(work, smtpCredentials)).host).toBe('mail.example.test')
    }))

  it('moves mail into another account: a copy there, the original in its Trash, and Undo reverses it', async () =>
    asUser(async () => {
      await db()
        .prepare(
          "INSERT INTO mailboxes(mail_account_id,path,name,uid_validity,special_use) VALUES(?,'Trash','Trash','7','\\Trash')",
        )
        .run(work.id)
      // One fake server per account, keyed by its login.
      const servers = new Map<
        string,
        { appended: string[][]; moved: [number, string][]; deleted: number[] }
      >()
      const makeClient = async () => {
        const login = (await mailCredentials()).user
        const server = servers.get(login) || { appended: [], moved: [], deleted: [] }
        servers.set(login, server)
        const client = {
          capabilities: new Set(['MOVE', 'UIDPLUS']),
          mailbox: null as unknown,
          connect: vi.fn(async () => {}),
          logout: vi.fn(async () => {}),
          close: vi.fn(),
          status: vi.fn(async () => ({ uidValidity: 7n })),
          getMailboxLock: vi.fn(async () => {
            client.mailbox = { uidValidity: 7n }
            return { release: vi.fn() }
          }),
          fetchOne: vi.fn(async (uid: number) => ({
            uid,
            flags: new Set(['\\Seen', '$Custom']),
            source: Buffer.from('Subject: Hello\r\n\r\nBody'),
            internalDate: new Date('2026-11-01T10:00:00Z'),
          })),
          append: vi.fn(async (_folder: string, _source: Buffer, flags: string[]) => {
            server.appended.push(flags)
            return { destination: 'INBOX', uid: 90, uidValidity: 7n }
          }),
          messageMove: vi.fn(async (uid: number, target: string) => {
            server.moved.push([uid, target])
            return { uidMap: new Map([[uid, 60 + server.moved.length]]), uidValidity: 7n }
          }),
          messageDelete: vi.fn(async (uid: number) => {
            server.deleted.push(uid)
            return true
          }),
        }
        return client as unknown as ImapFlow
      }
      const message = messages[work.id]!
      const start = await mailLocation(message)
      const result = await executeMailAction(
        {
          action: 'move',
          folder: 'INBOX',
          mailAccountId: home.id,
          messageIds: [message],
          requestId: crypto.randomUUID(),
        },
        makeClient,
      )
      expect(result.failures).toEqual([])
      expect(result.state).toBe('done')
      expect(result.changes[0]!.transfer).toMatchObject({
        original: { mailAccountId: work.id, folder: 'Trash', uid: 61 },
        copy: { mailAccountId: home.id, folder: 'INBOX', uid: 90 },
      })
      // Only flags every server keeps travel; the copy is confirmed before the original moves.
      expect(servers.get('me@home.test')!.appended).toEqual([['\\Seen']])
      expect(servers.get(work.user)!.moved).toEqual([[start.uid, 'Trash']])
      expect((await accountForMessage(message))?.id).toBe(home.id)
      expect(await mailLocation(message)).toMatchObject({ path: 'INBOX', uid: 90 })

      const undone = await undoMailAction(result.id, crypto.randomUUID(), makeClient)
      expect('results' in undone && undone.results.map(item => item.state)).toEqual(['done'])
      expect(servers.get(work.user)!.moved.at(-1)).toEqual([61, start.path])
      expect(servers.get('me@home.test')!.deleted).toEqual([90])
      expect((await accountForMessage(message))?.id).toBe(work.id)
      expect((await mailLocation(message)).path).toBe(start.path)
    }))

  it('rejects stale and busy draft mutations before opening the remote copy', async () =>
    asUser(async () => {
      const draft = await createDraft()
      const { id, revision } = draft
      await db()
        .prepare("UPDATE mail_drafts SET remote_uid=1,remote_folder='Drafts',remote_validity='7' WHERE id=?")
        .run(id)
      const open = vi.spyOn(mail, 'imapClient').mockRejectedValue(new Error('Unexpected IMAP connection'))
      try {
        await expect(moveDraftToAccount(id, home.id, revision - 1)).rejects.toMatchObject({ statusCode: 409 })
        await withLease(`mail:draft:${id}`, async () => {
          for (const work of [
            () => moveDraftToAccount(id, home.id, revision),
            () => discardDraft(id),
            () => syncDraft(id),
            () => queueSend(id, revision),
            () =>
              saveDraft({
                id,
                revision,
                to: [],
                cc: [],
                bcc: [],
                subject: '',
                text: '',
                attachmentIds: [],
                references: [],
              }),
          ]) {
            await expect(work()).rejects.toMatchObject({ statusCode: 409 })
          }
        })
        expect(open).not.toHaveBeenCalled()
      } finally {
        open.mockRestore()
      }
    }))

  it('sends a draft from the chosen account, and new mail from the default', async () =>
    asUser(async () => {
      const draft = await createDraft('new')
      expect(draft.mailAccountId).toBe(work.id)
      const moved = await moveDraftToAccount(draft.id, home.id, draft.revision)
      expect(moved).toMatchObject({ mailAccountId: home.id, revision: draft.revision + 1 })
      // A stale revision means the draft changed elsewhere; nothing moves.
      await expect(moveDraftToAccount(draft.id, work.id, draft.revision)).rejects.toThrow('changed elsewhere')
      await makeDefaultMailAccount(home.id)
      expect((await listMailAccounts()).map(account => account.id)).toEqual([home.id, work.id])
      expect((await createDraft('new')).mailAccountId).toBe(home.id)
      const summaries = await mailAccountSummaries()
      expect(summaries.map(item => [item.id, item.isDefault])).toEqual([
        [home.id, true],
        [work.id, false],
      ])
      await makeDefaultMailAccount(work.id)
    }))

  it('lets MCP tools list accounts, search one of them and send from one', async () => {
    // As an MCP request from a client granted mail access.
    setRequestAccountResolver(() => ({ accountId: user.id, mcpScopes: ['mail.read', 'mail.write'] }))
    try {
      const folders = await call<{ accounts: unknown[] }>(mailFoldersTool, {})
      expect(folders.accounts).toEqual([
        { id: work.id, label: expect.any(String), email: work.email, default: true },
        { id: home.id, label: expect.any(String), email: 'me@home.test', default: false },
      ])
      expect(JSON.stringify(folders)).not.toContain('password')
      const search = (accountId?: number) =>
        call<{ messages: { id: number }[] }>(mailSearchTool, {
          mode: 'keyword',
          limit: 30,
          offset: 0,
          accountId,
        })
      const ids = (found: { messages: { id: number }[] }) => found.messages.map(row => row.id).sort()
      expect(ids(await search())).toEqual([messages[work.id], messages[home.id]].sort())
      expect(ids(await search(home.id))).toEqual([messages[home.id]])
      const draft = await call<{ mailAccountId: number }>(mailDraftCreateTool, {
        mode: 'new',
        accountId: home.id,
      })
      expect(draft.mailAccountId).toBe(home.id)
    } finally {
      setRequestAccountResolver(undefined)
    }
  })

  it('removes an account with its mailboxes, and leaves the user without mail services', async () =>
    asUser(async () => {
      await deleteMailAccount(home.id)
      expect(
        await db().prepare('SELECT 1 AS found FROM mailboxes WHERE id=?').get(inbox[home.id]!),
      ).toBeNull()
      await deleteMailAccount(work.id)
      expect(await listMailAccounts()).toEqual([])
    }))
})
