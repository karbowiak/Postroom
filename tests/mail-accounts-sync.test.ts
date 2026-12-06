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
        flags: new Set(['\\Noselect']),
      }))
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
})
