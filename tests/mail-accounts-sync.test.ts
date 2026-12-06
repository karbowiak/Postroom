import { describe, expect, it, vi } from 'vitest'
import { createTestAccount } from './helpers/accounts'
import { db } from '../server/lib/db'
import { createMailAccount, listMailAccounts } from '../server/lib/mail-accounts'
import { accountJobs } from '../server/lib/background-jobs'
import { syncMail } from '../server/lib/mail'

// Each login sees its own server: both have an INBOX, and only one has a Projects folder.
const servers = vi.hoisted(() => ({
  folders: {} as Record<string, string[]>,
  broken: new Set<string>(),
  selectable: new Set<string>(),
  statusFailures: new Set<string>(),
  logins: [] as string[],
}))
vi.mock('imapflow', () => ({
  ImapFlow: class {
    user: string
    constructor(options: { auth: { user: string } }) {
      this.user = options.auth.user
    }
    on() {}
    async connect() {
      servers.logins.push(this.user)
      if (servers.broken.has(this.user)) throw new Error('Login refused')
    }
    async list() {
      return (servers.folders[this.user] || []).map(path => ({
        path,
        name: path,
        delimiter: '/',
        flags: new Set(servers.selectable.has(path) ? [] : ['\\Noselect']),
      }))
    }
    usable = true
    mailbox = { uidValidity: 1n, exists: 0 }
    async status(path: string) {
      if (servers.statusFailures.has(path)) throw new Error('Folder unavailable')
      return { messages: 0 }
    }
    async getMailboxLock() {
      return { release() {} }
    }
    async logout() {}
    close() {}
  },
}))

const user = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'sync-work@example.test',
  password: 'work-password',
})
const asUser = user.run
const paths = async (mailAccountId: number) =>
  (
    await db()
      .prepare('SELECT path FROM mailboxes WHERE mail_account_id=? ORDER BY path')
      .all<{ path: string }>(mailAccountId)
  ).map(row => row.path)

describe('syncing several mail accounts', () => {
  it('keeps each account’s folders apart, even with the same names', async () =>
    asUser(async () => {
      const home = await createMailAccount({
        label: 'Home',
        email: 'sync-home@example.test',
        host: 'imap.home.test',
        port: 993,
        security: 'tls',
        user: 'sync-home@example.test',
        password: 'home-password',
      })
      const [work] = await listMailAccounts()
      servers.folders['sync-work@example.test'] = ['INBOX', 'Projects']
      servers.folders['sync-home@example.test'] = ['INBOX', 'Family']
      await syncMail()
      expect(servers.logins.sort()).toEqual(['sync-home@example.test', 'sync-work@example.test'])
      expect(await paths(work!.id)).toEqual(['INBOX', 'Projects'])
      expect(await paths(home.id)).toEqual(['Family', 'INBOX'])

      // A folder removed on one server goes only from that account.
      servers.folders['sync-home@example.test'] = ['INBOX']
      servers.folders['sync-work@example.test'] = ['INBOX', 'Projects', 'Family']
      await syncMail()
      expect(await paths(home.id)).toEqual(['INBOX'])
      expect(await paths(work!.id)).toEqual(['Family', 'INBOX', 'Projects'])
    }))
  it('fails the job on a fatal login after attempting independent accounts', async () =>
    asUser(async () => {
      const [first, second] = await listMailAccounts()
      servers.broken.add(first!.user)
      servers.logins = []
      await expect(accountJobs['mail:sync'].run({})).rejects.toThrow(
        `Mail service ${first!.id}: Login refused`,
      )
      expect(servers.logins).toContain(second!.user)
      servers.broken.clear()
    }))
  it('records individual folder failures and retries the job only when all folders fail', async () =>
    asUser(async () => {
      const [service] = await listMailAccounts()
      servers.folders[service!.user] = ['Good', 'Bad']
      servers.selectable = new Set(['Good', 'Bad'])
      servers.statusFailures = new Set(['Bad'])
      expect(await accountJobs['mail:sync'].run({})).toMatchObject({ failures: 1 })
      expect(
        await db().prepare("SELECT status,processed,error FROM sync_runs WHERE status='partial'").get(),
      ).toMatchObject({ status: 'partial', processed: 0, error: 'Bad: Folder unavailable' })
      servers.statusFailures.add('Good')
      await expect(accountJobs['mail:sync'].run({})).rejects.toThrow(/Good: Folder unavailable/)
    }))
})
