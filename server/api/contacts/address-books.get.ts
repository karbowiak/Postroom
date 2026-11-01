import { db } from '../../lib/db'
import { preferredCollectionId } from '../../lib/groupware-preferences'
/** Address books grouped by account, in the order accounts were added. */
export default defineEventHandler(async () => {
  const rows = await db()
    .prepare(
      `SELECT c.id,c.name,c.connection_id AS "accountId",g.label AS "accountLabel"
    FROM dav_collections c LEFT JOIN groupware_accounts g ON g.account_id=c.account_id AND g.id=c.connection_id
    WHERE c.kind='contacts' ORDER BY g.created_at NULLS LAST,g.id,c.name,c.id`,
    )
    .all<{ id: number; name: string; accountId: number | null; accountLabel: string | null }>()
  const preferred = await preferredCollectionId('contacts')
  return { addressBooks: rows.map(row => ({ ...row, isDefault: row.id === preferred })) }
})
