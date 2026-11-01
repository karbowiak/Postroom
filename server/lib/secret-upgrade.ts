import { withAccount } from './account-context'
import { authDb } from './accounts'
import { db, safeError } from './db'
import { isCurrentSeal, openSecret, rewrapUserKeys, sealSecret } from './secret-box'

/**
 * Brings every stored secret to the current format at startup: secrets sealed directly with the master
 * key move to their user's own key, bound to their row, and user keys sealed with a retired master key
 * are re-sealed with the current one. Safe to run on every start; finished rows are skipped.
 */
export async function upgradeSecrets() {
  const users = await authDb()
    .prepare('SELECT id,credentials,totp_secret FROM accounts')
    .all<{ id: string; credentials: string; totp_secret: string | null }>()
  let upgraded = 0
  for (const user of users) {
    try {
      const reseal = async (binding: string, sealed: string) =>
        await sealSecret(user.id, binding, await openSecret(user.id, binding, sealed))
      if (!isCurrentSeal(user.credentials)) {
        await authDb()
          .prepare('UPDATE accounts SET credentials=? WHERE id=? AND credentials=?')
          .run(await reseal('credentials', user.credentials), user.id, user.credentials)
        upgraded++
      }
      if (user.totp_secret && !isCurrentSeal(user.totp_secret)) {
        await authDb()
          .prepare('UPDATE accounts SET totp_secret=? WHERE id=? AND totp_secret=?')
          .run(await reseal('totp', user.totp_secret), user.id, user.totp_secret)
        upgraded++
      }
      await withAccount(user.id, async () => {
        for (const row of await db()
          .prepare('SELECT id,secret FROM groupware_accounts')
          .all<{ id: number; secret: string }>()) {
          if (isCurrentSeal(row.secret)) continue
          await db()
            .prepare('UPDATE groupware_accounts SET secret=? WHERE id=? AND secret=?')
            .run(await reseal(`groupware:${row.id}`, row.secret), row.id, row.secret)
          upgraded++
        }
        const mail = await db()
          .prepare('SELECT id,secret,smtp FROM mail_accounts')
          .all<{ id: number; secret: string; smtp: string | null }>()
        for (const row of mail) {
          if (!isCurrentSeal(row.secret)) {
            await db()
              .prepare('UPDATE mail_accounts SET secret=? WHERE id=?')
              .run(await reseal(`mail:${row.id}`, row.secret), row.id)
            upgraded++
          }
          if (row.smtp && !isCurrentSeal(row.smtp)) {
            await db()
              .prepare('UPDATE mail_accounts SET smtp=? WHERE id=?')
              .run(await reseal(`smtp:${row.id}`, row.smtp), row.id)
            upgraded++
          }
        }
      })
    } catch (error) {
      console.error(`[secrets] could not upgrade the secrets of ${user.id}: ${safeError(error)}`)
    }
  }
  const rewrapped = await rewrapUserKeys()
  if (upgraded || rewrapped) {
    console.log(`[secrets] re-sealed ${upgraded} secret(s) and ${rewrapped} user key(s)`)
  }
  return { upgraded, rewrapped }
}
