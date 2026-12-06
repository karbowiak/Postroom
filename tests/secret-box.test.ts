import { randomBytes } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { authDb } from '../server/lib/accounts'
import { createTestAccount } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import { listMailAccounts } from '../server/lib/mail-accounts'
import { masterKey, openSecret, reloadMasterKeys, rewrapUserKeys, sealSecret } from '../server/lib/secret-box'

const mail = (user: string) => ({ host: 'mail.example.test', port: 993, user, password: `${user}-password` })
const alice = await createTestAccount(mail('alice-keys@example.test'))
const bob = await createTestAccount(mail('bob-keys@example.test'))
const originalKey = process.env.POSTROOM_MASTER_KEY
afterAll(() => {
  process.env.POSTROOM_MASTER_KEY = originalKey
  delete process.env.POSTROOM_RETIRED_MASTER_KEYS
  reloadMasterKeys()
})

describe('secret box', () => {
  it('opens a secret only for its own user and binding', async () => {
    const sealed = await sealSecret(alice.id, 'mail:1', 'hunter2')
    expect(sealed).not.toContain('hunter2')
    await expect(openSecret(alice.id, 'mail:1', JSON.stringify({ v: 1 }))).rejects.toThrow(
      'Unsupported secret format',
    )
    expect(await openSecret(alice.id, 'mail:1', sealed)).toBe('hunter2')
    // Copied to another row, another kind of secret, or another user: it does not open.
    await expect(openSecret(alice.id, 'mail:2', sealed)).rejects.toThrow()
    await expect(openSecret(alice.id, 'smtp:1', sealed)).rejects.toThrow()
    await expect(openSecret(bob.id, 'mail:1', sealed)).rejects.toThrow()
  })

  it('leaves no service password readable in the database', async () =>
    withAccount(alice.id, async () => {
      const [account] = await listMailAccounts()
      expect(account!.password).toBe('alice-keys@example.test-password')
      const row = await authDb()
        .prepare('SELECT credentials,data_key FROM accounts WHERE id=?')
        .one<{ credentials: string; data_key: string }>(alice.id)
      const stored = await db()
        .prepare('SELECT secret FROM mail_accounts WHERE id=?')
        .one<{ secret: string }>(account!.id)
      for (const value of [row.credentials, row.data_key, stored.secret]) {
        expect(value).not.toContain('password')
        expect(JSON.parse(value).v).toBe(2)
      }
    }))

  it('rotates the master key by re-sealing each user key, without touching the secrets', async () => {
    const before = await sealSecret(bob.id, 'credentials:test', 'still-readable')
    const oldKey = masterKey().toString('hex')
    process.env.POSTROOM_MASTER_KEY = randomBytes(32).toString('hex')
    process.env.POSTROOM_RETIRED_MASTER_KEYS = oldKey
    reloadMasterKeys()
    expect(await rewrapUserKeys()).toBeGreaterThanOrEqual(2)
    expect(await rewrapUserKeys()).toBe(0)
    // With the old key gone entirely, everything still opens through the re-sealed user keys.
    delete process.env.POSTROOM_RETIRED_MASTER_KEYS
    reloadMasterKeys()
    expect(await openSecret(bob.id, 'credentials:test', before)).toBe('still-readable')
    expect((await withAccount(bob.id, listMailAccounts))[0]!.password).toBe('bob-keys@example.test-password')
  })
})
