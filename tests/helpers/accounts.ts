import { createGroupwareAccount } from '../../server/lib/groupware-accounts'
import { randomBytes } from 'node:crypto'
import { authDb, type Account, type MailCredentials } from '../../server/lib/accounts'
import { withAccount } from '../../server/lib/account-context'
import { createMailAccount, currentMailAccount } from '../../server/lib/mail-accounts'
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

/** The mail service that owns folders seeded in the current user's scope. */
export async function testMailAccountId() {
  const account = await currentMailAccount()
  if (!account) throw new Error('The mailbox fixture requires a mail account')
  return account.id
}

export function createTestGroupwareAccount() {
  return createGroupwareAccount({
    kind: 'nextcloud',
    label: 'Test DAV',
    url: 'https://cloud.test',
    user: 'fixture',
    password: 'fixture',
    syncMinutes: null,
  })
}
