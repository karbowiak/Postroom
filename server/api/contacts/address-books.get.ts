import { db } from '../../lib/db'
export default defineEventHandler(() => {
  const rows = db()
    .prepare(`SELECT id,name FROM dav_collections WHERE kind='contacts' ORDER BY name COLLATE NOCASE,id`)
    .all() as { id: number; name: string }[]
  return { addressBooks: rows }
})
