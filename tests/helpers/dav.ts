import { vi } from 'vitest'
import { db } from '../../server/lib/db'
import { clearDavCache } from '../../server/lib/dav'

export function createDavWriteClient() {
  return {
    createObject: vi.fn(),
    updateObject: vi.fn(),
    deleteObject: vi.fn(),
    fetchCalendarObjects: vi.fn(),
    fetchVCards: vi.fn(),
  }
}

export function davResponse(status: number, etag?: string) {
  return new Response(null, { status, headers: etag ? { ETag: etag } : {} })
}

export async function resetDavFixtures() {
  await db().prepare('DELETE FROM dav_collections').run()
  clearDavCache()
}

export async function seedDavCollection(
  connectionId: number,
  kind: 'calendar' | 'contacts',
  url: string,
  name: string,
) {
  const result = await db()
    .prepare('INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,?,?,?)')
    .run(connectionId, kind, url, name)
  return Number(result.lastInsertRowid)
}

export async function seedDavObject(input: {
  collectionId: number
  url: string
  data: string
  etag: string
  syncedAt: string
  searchText?: string
}) {
  const result = await db()
    .prepare('INSERT INTO dav_objects(collection_id,url,etag,data,search_text,synced_at) VALUES(?,?,?,?,?,?)')
    .run(input.collectionId, input.url, input.etag, input.data, input.searchText ?? '', input.syncedAt)
  return Number(result.lastInsertRowid)
}
