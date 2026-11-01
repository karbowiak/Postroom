import { describe, expect, it, vi } from 'vitest'
import { registerAccount } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import { createMailAccount, listMailAccounts } from '../server/lib/mail-accounts'
import { syncMail } from '../server/lib/mail'

// Each login sees its own server: both have an INBOX, and only one has a Projects folder.
const servers = vi.hoisted(() => ({
  folders: {} as Record<string, string[]>,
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

const user = await registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'sync-work@example.test',
  password: 'work-password',
})
const asUser = <T>(work: () => Promise<T>) => withAccount(user.id, work)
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
})
