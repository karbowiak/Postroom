import { db } from '../../lib/db'
import { preferredCollectionId } from '../../lib/groupware-preferences'
export default defineEventHandler(async () => {
  const rows = (await db()
    .prepare(`SELECT id,name FROM dav_collections WHERE kind='contacts' ORDER BY name,id`)
    .all()) as {
    id: number
    name: string
  }[]
  const preferred = await preferredCollectionId('contacts')
  return {
    addressBooks: rows
      .sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred))
      .map(row => ({ ...row, isDefault: row.id === preferred })),
  }
})
