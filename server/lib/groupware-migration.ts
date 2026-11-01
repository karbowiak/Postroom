import { withAccount } from './account-context'
import { authDb, credentials, saveCredentials } from './accounts'
import { db, safeError } from './db'
import { saveGroupware } from './connections'
import { listGroupwareAccounts, servesCalendar, servesContacts } from './groupware-accounts'

/**
 * Moves the single groupware connection that used to live in each user's encrypted credentials into
 * groupware accounts, attaches the already-synchronized collections to them (so nothing re-downloads
 * or loses its default), and then clears the old copy. Safe to run again after an interruption.
 */
export async function migrateLegacyGroupware() {
  const accounts = await authDb().prepare('SELECT id FROM accounts').all<{ id: string }>()
  for (const { id } of accounts) {
    try {
      await withAccount(id, async () => {
        const saved = await credentials(id)
        const legacy =
          saved.groupware !== undefined && saved.groupware !== null
            ? saved.groupware
            : saved.nextcloud
              ? ({ provider: 'nextcloud', nextcloud: saved.nextcloud } as const)
              : null
        if (!legacy) return
        if (!(await listGroupwareAccounts()).length) await saveGroupware(legacy)
        const current = await listGroupwareAccounts()
        const calendars = current.find(account => servesCalendar(account.kind))
        const contacts = current.find(account => servesContacts(account.kind))
        if (calendars) {
          await db()
            .prepare(
              "UPDATE dav_collections SET connection_id=? WHERE kind='calendar' AND connection_id IS NULL",
            )
            .run(calendars.id)
        }
        if (contacts) {
          await db()
            .prepare(
              "UPDATE dav_collections SET connection_id=? WHERE kind='contacts' AND connection_id IS NULL",
            )
            .run(contacts.id)
        }
        // The cached collections are current: mark the accounts synced as of the last groupware run.
        await db()
          .prepare(
            `UPDATE groupware_accounts SET sync_requested_at=NULL,synced_at=(
            SELECT (extract(epoch FROM max(started_at))*1000)::bigint FROM sync_runs WHERE source IN ('groupware','nextcloud'))
          WHERE synced_at IS NULL`,
          )
          .run()
        // The old copy stays as an unread backup, so removing every account later cannot resurrect it.
        await saveCredentials(id, { ...saved, groupware: null, nextcloud: null, legacyGroupware: legacy })
        console.log(`[groupware] moved ${current.length} account(s) out of stored credentials for ${id}`)
      })
    } catch (error) {
      console.error(`[groupware] could not migrate the connection for ${id}: ${safeError(error)}`)
    }
  }
}
