import { describe, expect, it } from 'vitest'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import { instanceUsage } from '../server/lib/instance-usage'

const mail = (user: string) => ({ host: 'mail.example.test', port: 993, user, password: `${user}-password` })
const busy = await createTestAccount(mail('usage-busy@example.test'))
const quiet = await createTestAccount(mail('usage-quiet@example.test'))

describe('server-wide usage', () => {
  it('counts each user’s mail inside their own account and totals it', async () => {
    await withAccount(busy.id, async () => {
      await db()
        .prepare('INSERT INTO mailboxes(mail_account_id,path,name,indexed_count) VALUES(?,?,?,?)')
        .run(await testMailAccountId(), 'Usage', 'Usage', 12)
    })
    const usage = await instanceUsage()
    const row = (id: string) => usage.users.find(user => user.id === id)!
    expect(row(busy.id)).toMatchObject({ email: 'usage-busy@example.test', messages: 12, mailAccounts: 1 })
    expect(row(quiet.id).messages).toBe(0)
    expect(usage.totals.messages).toBe(usage.users.reduce((sum, user) => sum + user.messages, 0))
    expect(usage.database).toBeGreaterThan(0)
  })
})
