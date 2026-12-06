import { randomBytes } from 'node:crypto'
import { authDb, type Account, type MailCredentials } from '../../server/lib/accounts'
import { withAccount } from '../../server/lib/account-context'
import { createConnectedAccount } from '../../server/lib/connected-account-store'
import { createMailAccount } from '../../server/lib/mail-accounts'
import { serverHost } from '../../server/lib/server-identity'
import { createInvite, hashPassword, insertUser, registerUser, type Role } from '../../server/lib/users'

export type TestAccount = Account & {
  /** Runs work as this user. */
  run<T>(work: () => T): T
}

/**
 * A synthetic user, stored the way the app stores one: a password user whose mailbox is their first
 * mail account, under a connected account of its own. With an empty mailbox password the user has no
 * mail account. Nothing contacts the mail server. `created` sees the user as soon as the row exists.
 */
export async function createTestAccount(
  mail: MailCredentials,
  options: { password?: string; name?: string; role?: Role; created?: (account: Account) => void } = {},
): Promise<TestAccount> {
  const passwordHash = await hashPassword(options.password ?? randomBytes(16).toString('hex'))
  const account = await authDb()
    .transaction(
      async () =>
        await insertUser({
          email: mail.user,
          name: options.name ?? '',
          passwordHash,
          role: options.role ?? 'user',
        }),
    )
    .immediate()
  options.created?.(account)
  if (mail.password) {
    await withAccount(account.id, async () => {
      await createMailAccount({
        label: '',
        email: mail.user.includes('@') ? mail.user : '',
        host: serverHost(mail.host),
        port: mail.port,
        security: mail.security || 'tls',
        user: mail.user,
        password: mail.password,
        connectedAccountId: await createConnectedAccount('imap'),
      })
    })
  }
  return { ...account, run: work => withAccount(account.id, work) }
}

export async function createInvitedTestUser(
  adminId: string,
  input: { email: string; password: string; name?: string },
) {
  const invite = await createInvite(adminId, { role: 'user', days: 1 })
  return await registerUser({ ...input, name: input.name ?? '', invite: invite.token })
}
