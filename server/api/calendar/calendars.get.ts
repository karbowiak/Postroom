import { db } from '../../lib/db'
export default defineEventHandler(() => {
  const rows = db()
    .prepare(
      `SELECT id,name,color FROM dav_collections WHERE kind='calendar' ORDER BY name COLLATE NOCASE,id`,
    )
    .all() as { id: number; name: string; color: string | null }[]
  // Nextcloud sharing privileges are not cached, so every calendar is offered; the server enforces them.
  return { calendars: rows.map(row => ({ ...row, writable: true })) }
})
