import { db } from '../../lib/db'
import { preferredCollectionId } from '../../lib/groupware-preferences'
export default defineEventHandler(async () => {
  const rows = (await db()
    .prepare(`SELECT id,name,color FROM dav_collections WHERE kind='calendar' ORDER BY name,id`)
    .all()) as {
    id: number
    name: string
    color: string | null
  }[]
  // Nextcloud sharing privileges are not cached, so every calendar is offered; the server enforces them.
  const preferred = await preferredCollectionId('calendar')
  return {
    calendars: rows
      .sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred))
      .map(row => ({ ...row, writable: true, isDefault: row.id === preferred })),
  }
})
