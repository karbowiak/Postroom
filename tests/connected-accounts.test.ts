import { describe, expect, it } from 'vitest'
import { registerAccount } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import { createGroupwareAccount } from '../server/lib/groupware-accounts'
import {
  attachConnectedAccountsFor,
  connectedAccountViews,
  moveService,
  removeConnectedAccount,
  renameConnectedAccount,
} from '../server/lib/connected-accounts'

const user = await registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'grouped@example.test',
  password: 'grouped-password',
})
const asUser = <T>(work: () => Promise<T>) => withAccount(user.id, work)

describe('connected accounts', () => {
  it('gives existing mail and groupware accounts a parent each, once', async () =>
    asUser(async () => {
      await createGroupwareAccount({
        kind: 'nextcloud',
        label: 'Home cloud',
        url: 'https://cloud.example.test',
        user: 'grouped',
        password: 'dav-password',
        syncMinutes: null,
      })
      await attachConnectedAccountsFor(user.id)
      await attachConnectedAccountsFor(user.id)
      const accounts = await connectedAccountViews()
      expect(
        accounts.map(account => [account.provider, account.mail.length, account.groupware.length]),
      ).toEqual([
        ['imap', 1, 0],
        ['nextcloud', 0, 1],
      ])
      expect(accounts[0]!.label).toBe('grouped@example.test')
      expect(accounts[1]!.label).toBe('Home cloud')
      expect(JSON.stringify(accounts)).not.toMatch(/grouped-password|dav-password/)
    }))

  it('files a service under another account, and drops the card it leaves empty', async () =>
    asUser(async () => {
      const [mail, cloud] = await connectedAccountViews()
      await moveService('groupware', cloud!.groupware[0]!.id, mail!.id)
      await renameConnectedAccount(mail!.id, 'Everything')
      const [only, ...rest] = await connectedAccountViews()
      expect(rest).toEqual([])
      expect(only).toMatchObject({ label: 'Everything', mail: [{ user: 'grouped@example.test' }] })
      expect(only!.groupware[0]!.kind).toBe('nextcloud')
    }))

  it('removes an account together with its services', async () =>
    asUser(async () => {
      const [only] = await connectedAccountViews()
      await removeConnectedAccount(only!.id)
      expect(await connectedAccountViews()).toEqual([])
      expect(await db().prepare('SELECT count(*)::int AS n FROM mail_accounts').one<{ n: number }>()).toEqual(
        {
          n: 0,
        },
      )
      expect(
        await db().prepare('SELECT count(*)::int AS n FROM groupware_accounts').one<{ n: number }>(),
      ).toEqual({ n: 0 })
    }))
})
