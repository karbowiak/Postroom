import { db } from './db'
import { databaseAccountId } from './postgres'

export type DavRow = {
  id: number
  collection: string
  collection_id: number
  etag: string | null
  synced_at: string
}
const limit = 20000
const cache = new Map<string, { stamp: string; value: unknown }>()
export const davParseStats = { parses: 0 }
export function clearDavCache() {
  cache.clear()
  davParseStats.parses = 0
}
export function invalidateDavObject(id: number) {
  for (const key of cache.keys()) if (key.endsWith(`:${id}`)) cache.delete(key)
}

/** Cold objects load in bounded batches; warm lists only fetch lightweight version metadata. */
export async function* parsedDavRows<T>(
  rows: DavRow[],
  kind: (row: DavRow) => string,
  parse: (row: DavRow, data: string) => T,
): AsyncGenerator<{ row: DavRow; ok: true; value: T } | { row: DavRow; ok: false }> {
  const accountId = databaseAccountId()
  const key = (row: DavRow) => `${accountId}:${kind(row)}:${row.id}`
  const stamp = (row: DavRow) => `${row.etag ?? ''}|${row.synced_at}`
  const hit = (row: DavRow) => {
    const entry = cache.get(key(row))
    return entry?.stamp === stamp(row) ? entry : undefined
  }
  for (let start = 0; start < rows.length; start += 250) {
    const batch = rows.slice(start, start + 250)
    const missing = batch.filter(row => !hit(row)).map(row => row.id)
    const data = missing.length
      ? await db()
          .prepare(`SELECT id,data FROM dav_objects WHERE id IN (${missing.map(() => '?').join(',')})`)
          .all<{ id: number; data: string }>(...missing)
      : []
    const bodies = new Map(data.map(row => [row.id, row.data]))
    for (const row of batch) {
      const entry = hit(row)
      if (entry) {
        yield { row, ok: true, value: entry.value as T }
        continue
      }
      const body = bodies.get(row.id)
      if (body === undefined) {
        yield { row, ok: false }
        continue
      }
      try {
        davParseStats.parses++
        const value = parse(row, body)
        if (cache.size >= limit) cache.delete(cache.keys().next().value!)
        cache.set(key(row), { stamp: stamp(row), value })
        yield { row, ok: true, value }
      } catch {
        yield { row, ok: false }
      }
    }
  }
}
