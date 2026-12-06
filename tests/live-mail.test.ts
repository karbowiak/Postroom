import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { deleteUser } from '../server/lib/users'
import { authDb } from '../server/lib/accounts'
import { createDraft } from '../server/lib/mail-draft-create'
import { addDraftAttachment, getDraft } from '../server/lib/mail-compose'
import { getMailAccount } from '../server/lib/mail-accounts'
import { removeMailAccount, editMailAccount } from '../server/lib/mail-account-settings'
import { db } from '../server/lib/db'
import { startLiveMail, stopLiveMail, liveMailStatus, startAccountLive } from '../server/lib/live-mail'

const network = vi.hoisted(() => ({ accounts: [] as { id: string }[], make: vi.fn(), verify: vi.fn() }))
vi.mock('../server/lib/accounts', async original => ({
  ...(await original<typeof import('../server/lib/accounts')>()),
  listAccounts: async () => network.accounts,
}))
vi.mock('../server/lib/mail', () => ({
  imapClient: network.make,
  verifyMailLogin: network.verify,
  syncMail: vi.fn().mockResolvedValue({ processed: 0 }),
}))

class LiveClient extends EventEmitter {
  usable = false
  idling = true
  capabilities = new Set(['IDLE'])
  mailboxOpen = vi.fn().mockResolvedValue(undefined)
  async connect() {
    this.usable = true
  }
  async idle() {
    await new Promise<void>(resolve => this.once('close', resolve))
  }
  close() {
    this.usable = false
    this.emit('close')
  }
  async logout() {
    this.close()
  }
}

afterEach(async () => {
  await stopLiveMail()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('IMAP listener lifecycle', () => {
  it.each(['user', 'service', 'admin-deleted user'])(
    'stops a removed %s watcher without further status writes',
    async kind => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const account = await createTestAccount({
        host: 'mail.example.test',
        port: 993,
        user: `removed-${kind}@example.test`,
        password: 'fixture',
      })
      network.accounts = [account]
      const client = new LiveClient()
      network.make.mockReset().mockResolvedValue(client)
      await startLiveMail()
      await vi.waitFor(() => expect(client.mailboxOpen).toHaveBeenCalled())
      const log = vi.spyOn(console, 'error')
      if (kind === 'user') {
        await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
        network.accounts = []
        await vi.advanceTimersByTimeAsync(30000)
      } else if (kind === 'admin-deleted user') {
        const actor = await createTestAccount(
          { host: 'mail.example.test', port: 993, user: 'admin-remove@example.test', password: '' },
          { role: 'admin' },
        )
        await deleteUser(actor.id, account.id)
      } else {
        await account.run(async () => await removeMailAccount(await testMailAccountId()))
      }
      await vi.waitFor(() => expect(client.usable).toBe(false))
      client.emit('exists')
      await stopLiveMail()
      expect(log).not.toHaveBeenCalled()
    },
  )

  it('keeps a non-IDLE service polling across scans without reconnecting', async () => {
    const account = await createTestAccount({
      host: 'mail.example.test',
      port: 993,
      user: 'poll@example.test',
      password: 'fixture',
    })
    network.accounts = [account]
    const client = new LiveClient()
    client.capabilities.clear()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const logout = vi.spyOn(client, 'logout')
    network.make.mockReset().mockResolvedValue(client)
    await startLiveMail()
    await vi.waitFor(() => expect(logout).toHaveBeenCalled())
    await vi.waitFor(async () =>
      expect(
        await account.run(() => db().prepare("SELECT 1 FROM leases WHERE name LIKE 'imap:live:%'").get()),
      ).toBeNull(),
    )
    await vi.advanceTimersByTimeAsync(120_000)
    await startAccountLive(account.id)
    expect(await account.run(liveMailStatus)).toMatchObject({ state: 'polling', connected: false })
    expect(network.make).toHaveBeenCalledTimes(1)
    await account.run(async () => await removeMailAccount(await testMailAccountId()))
    expect((await account.run(liveMailStatus)).folders).toEqual([])
  })

  it('requires a new password before probing a new login and isolates colliding UIDs after replacement', async () => {
    const owner = await createTestAccount({
      host: 'old.example.test',
      port: 993,
      user: 'replace@example.test',
      password: 'old',
    })
    network.accounts = [owner]
    const before = new LiveClient()
    const after = new LiveClient()
    network.make.mockReset().mockResolvedValueOnce(before).mockResolvedValue(after)
    network.verify.mockReset().mockResolvedValue(true)
    await startLiveMail()
    await vi.waitFor(() => expect(before.mailboxOpen).toHaveBeenCalled())
    await owner.run(async () => {
      const id = await testMailAccountId()
      const fields = {
        provider: 'imap' as const,
        label: 'Replacement',
        email: owner.email,
        server: 'new.example.test',
        user: owner.email,
      }
      await expect(editMailAccount(id, fields)).rejects.toMatchObject({ statusCode: 400 })
      expect(network.verify).not.toHaveBeenCalled()
      const seedMessage = async (service: number) => {
        const box = await db()
          .prepare(
            "INSERT INTO mailboxes(mail_account_id,path,name,uid_validity) VALUES(?,'INBOX','Inbox','1')",
          )
          .run(service)
        return (
          await db()
            .prepare(
              "INSERT INTO messages(mailbox_id,uid,date,content_hash,indexed_at) VALUES(?,1,now(),'same','now')",
            )
            .run(box.lastInsertRowid)
        ).lastInsertRowid
      }
      const original = await seedMessage(id)
      const draft = await createDraft()
      const file = await addDraftAttachment(draft.id, 'draft.txt', 'text/plain', Buffer.from('fixture'))
      const uncertain = await createDraft()
      await db().prepare("UPDATE mail_drafts SET state='uncertain' WHERE id=?").run(uncertain.id)
      for (const state of ['sending', 'sent-unfiled']) {
        await db().prepare('UPDATE mail_drafts SET state=? WHERE id=?').run(state, draft.id)
        await expect(editMailAccount(id, { ...fields, password: 'new' })).rejects.toMatchObject({
          statusCode: 409,
        })
      }
      await db()
        .prepare("UPDATE mail_drafts SET state='queued',remote_uid=1,remote_folder='Drafts' WHERE id=?")
        .run(draft.id)
      const saved = await editMailAccount(id, { ...fields, password: 'new' })
      await vi.waitFor(() => expect(after.mailboxOpen).toHaveBeenCalled())
      expect(before.usable).toBe(false)
      expect(await db().prepare('SELECT 1 FROM messages WHERE id=?').get(original)).toBeNull()
      expect(await seedMessage(saved.id)).not.toBe(original)
      expect((await getMailAccount(saved.id)).password).toBe('new')
      expect(await getDraft(draft.id)).toMatchObject({
        mailAccountId: saved.id,
        state: 'draft',
        attachments: [{ id: file.id }],
      })
      expect(await getDraft(uncertain.id)).toMatchObject({ state: 'uncertain' })
      expect(
        await db()
          .prepare(
            'SELECT 1 FROM mail_drafts WHERE id=? AND (remote_uid IS NOT NULL OR revision>remote_revision)',
          )
          .get(draft.id),
      ).toBeNull()
    })
  })

  it('drains a listener and its status writes before shutdown, including after a transient persistence error', async () => {
    const account = await createTestAccount({
      host: 'mail.example.test',
      port: 993,
      user: 'live-lifecycle@example.test',
      password: 'fixture',
    })
    network.accounts = [account]
    const client = new LiveClient()
    network.make.mockReset().mockResolvedValue(client)
    await startLiveMail()
    await vi.waitFor(() => expect(client.mailboxOpen).toHaveBeenCalledWith('INBOX', { readOnly: true }))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const prepare = db().prepare.bind(db())
    let fail = true
    vi.spyOn(db(), 'prepare').mockImplementation(sql => {
      const statement = prepare(sql)
      if (fail && sql.includes('INSERT INTO connection_state')) {
        fail = false
        vi.spyOn(statement, 'run').mockRejectedValueOnce(new Error('Transient status write'))
      }
      return statement
    })
    client.emit('exists')
    await vi.waitFor(() => expect(log).toHaveBeenCalled())
    await stopLiveMail()
    await withAccount(account.id, async () => {
      expect(await db().prepare('SELECT state FROM connection_state WHERE folder=?').get('INBOX')).toEqual({
        state: 'disconnected',
      })
      expect(await db().prepare("SELECT 1 FROM leases WHERE name LIKE 'imap:live:%'").get()).toBeNull()
    })
  })
})
