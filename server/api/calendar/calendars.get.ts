import { db } from '../../lib/db'
import { preferredCollectionId } from '../../lib/groupware-preferences'
/** Calendars grouped by account (in the order accounts were added), each with its server colour. */
export default defineEventHandler(async () => {
  const rows = await db()
    .prepare(
      `SELECT c.id,c.name,c.color,c.connection_id AS "accountId",g.label AS "accountLabel"
    FROM dav_collections c LEFT JOIN groupware_accounts g ON g.account_id=c.account_id AND g.id=c.connection_id
    WHERE c.kind='calendar' ORDER BY g.created_at NULLS LAST,g.id,c.name,c.id`,
    )
    .all<{
      id: number
      name: string
      color: string | null
      accountId: number | null
      accountLabel: string | null
    }>()
  // Nextcloud sharing privileges are not cached, so every calendar is offered; the server enforces them.
  const preferred = await preferredCollectionId('calendar')
  return { calendars: rows.map(row => ({ ...row, writable: true, isDefault: row.id === preferred })) }
})
