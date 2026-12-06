import { mailAccountCount } from './mail-accounts'
import { withAccount } from './account-context'
import { authDb } from './accounts'
import { accountStorage } from './account-storage'
import { db } from './db'
import type { InstanceUsage } from '../../shared/system-info'

/**
 * Server-wide usage for Administration → System: the database as a whole and each user's share.
 * Each user's figures are read inside their own account, so row-level security still applies.
 */
export async function instanceUsage(): Promise<InstanceUsage> {
  const users = await authDb()
    .prepare('SELECT id,email,name,role,disabled_at FROM accounts ORDER BY created_at')
    .all<{ id: string; email: string; name: string | null; role: string; disabled_at: number | null }>()
  const { size } = await authDb()
    .prepare('SELECT pg_database_size(current_database())::bigint AS size')
    .one<{ size: number }>()
  const perUser = []
  for (const user of users) {
    perUser.push(
      await withAccount(user.id, async () => {
        const counts = await db()
          .prepare(
            `SELECT coalesce((SELECT sum(indexed_count) FROM mailboxes),0)::bigint AS messages,
            (SELECT count(*) FROM groupware_accounts)::int AS "groupwareAccounts",
            (SELECT count(*) FROM dav_objects)::int AS items`,
          )
          .one<{ messages: number; groupwareAccounts: number; items: number }>()
        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          disabled: !!user.disabled_at,
          ...counts,
          mailAccounts: await mailAccountCount(),
          storage: (await accountStorage()).database,
        }
      }),
    )
  }
  return {
    database: size,
    totals: {
      users: users.length,
      messages: perUser.reduce((sum, user) => sum + user.messages, 0),
      accounts: perUser.reduce((sum, user) => sum + user.mailAccounts + user.groupwareAccounts, 0),
    },
    users: perUser,
  }
}
