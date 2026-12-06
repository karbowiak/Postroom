import { createError } from 'h3'
import { db, safeError, transaction } from './db'
import { davClient, invalidateDavObject } from './dav'
import { publishEvent } from './events'
import { groupwareFingerprint, assertGroupwareCurrent } from './groupware-config'
import { inCollectionScope } from './groupware-accounts'
export type DavKind = 'calendar' | 'contacts'
export type DavObjectRow = {
  id: number
  collection_id: number
  collection_url: string
  url: string
  etag: string | null
  data: string
}
const contentTypes: Record<DavKind, string> = {
  calendar: 'text/calendar; charset=utf-8',
  contacts: 'text/vcard; charset=utf-8',
}
const nouns: Record<
  DavKind,
  {
    item: string
    collection: string
  }
> = {
  calendar: { item: 'event', collection: 'Calendar' },
  contacts: { item: 'contact', collection: 'Address book' },
}
/** Runs a DAV operation, passing HTTP errors through and turning anything else into a safe 502. */
export async function guardDav<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error && typeof error === 'object' && 'statusCode' in error) throw error
    throw createError({ statusCode: 502, message: `Groupware request failed: ${safeError(error)}` })
  }
}
export async function davCollection(collectionId: number, kind: DavKind) {
  const row = (await db()
    .prepare('SELECT id,url FROM dav_collections WHERE id=? AND kind=?')
    .get(collectionId, kind)) as
    | {
        id: number
        url: string
      }
    | undefined
  if (!row) throw createError({ statusCode: 404, message: `${nouns[kind].collection} not found` })
  return row
}
export async function davObject(objectId: number, kind: DavKind): Promise<DavObjectRow> {
  const row = (await db()
    .prepare(
      `SELECT o.id,o.collection_id,c.url AS collection_url,o.url,o.etag,o.data FROM dav_objects o
       JOIN dav_collections c ON c.id=o.collection_id WHERE o.id=? AND c.kind=?`,
    )
    .get(objectId, kind)) as DavObjectRow | undefined
  if (!row) throw createError({ statusCode: 404, message: 'Object not found' })
  return row
}
function requiredEtag(row: DavObjectRow) {
  if (!row.etag?.trim() || row.etag.trim() === '*') {
    throw createError({
      statusCode: 409,
      message: 'Synchronize and read this item again before changing it. It has no usable version.',
    })
  }
  return row.etag
}
function assertOk(kind: DavKind, response: Response) {
  if (response.ok) return
  if (response.status === 412) {
    throw createError({
      statusCode: 409,
      message: `This ${nouns[kind].item} changed on the server. Reload and try again.`,
    })
  }
  if (response.status === 404 || response.status === 410) {
    throw createError({ statusCode: 409, message: 'This item no longer exists on the server. Reload.' })
  }
  if (response.status === 403) {
    throw createError({ statusCode: 403, message: 'The provider does not allow changes to this collection.' })
  }
  throw createError({
    statusCode: 502,
    message: `The provider rejected the change (HTTP ${response.status}).`,
  })
}
async function currentEtag(
  kind: DavKind,
  collectionUrl: string,
  url: string,
  data: string,
): Promise<string | null> {
  try {
    const client = await davClient(kind === 'calendar' ? 'caldav' : 'carddav')
    const [object] =
      kind === 'calendar'
        ? await client.fetchCalendarObjects({ calendar: { url: collectionUrl }, objectUrls: [url] })
        : await client.fetchVCards({ addressBook: { url: collectionUrl }, objectUrls: [url] })
    return object?.url === url && object.data === data ? object.etag || null : null
  } catch {
    return null
  }
}
async function afterWrite(collectionId: number, url: string, data: string, etag: string | null) {
  const now = new Date().toISOString()
  const result = await transaction(async () => {
    await db()
      .prepare(
        `INSERT INTO dav_objects(collection_id,url,etag,data,search_text,synced_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(account_id,url) DO UPDATE SET etag=excluded.etag,data=excluded.data,search_text=excluded.search_text,synced_at=excluded.synced_at`,
      )
      .run(collectionId, url, etag, data, data.toLowerCase(), now)
    return (await db().prepare('SELECT id FROM dav_objects WHERE url=?').get(url)) as {
      id: number
    }
  })
  invalidateDavObject(result.id)
  await publishEvent('sync', { source: 'groupware', state: 'success' })
  return result.id
}
/** PUT a new object with If-None-Match: * and cache it locally. Returns the local object id. */
export async function davCreate(kind: DavKind, collectionId: number, filename: string, data: string) {
  return await inCollectionScope(collectionId, async () => await create(kind, collectionId, filename, data))
}
async function create(kind: DavKind, collectionId: number, filename: string, data: string) {
  const fingerprint = await groupwareFingerprint()
  const collection = await davCollection(collectionId, kind)
  const url = `${collection.url.replace(/\/+$/, '')}/${encodeURIComponent(filename).replaceAll('%40', '@')}`
  return await guardDav(async () => {
    const client = await davClient(kind === 'calendar' ? 'caldav' : 'carddav')
    const response = await client.createObject({
      url,
      data,
      headers: { 'Content-Type': contentTypes[kind], 'If-None-Match': '*' },
    })
    assertOk(kind, response)
    const etag = response.headers.get('etag') || (await currentEtag(kind, collection.url, url, data))
    await assertGroupwareCurrent(fingerprint)
    return await afterWrite(collection.id, url, data, etag)
  })
}
/** PUT replacement data with If-Match: <cached etag> and refresh the local row. */
export async function davUpdate(kind: DavKind, row: DavObjectRow, data: string) {
  return await inCollectionScope(row.collection_id, async () => await update(kind, row, data))
}
async function update(kind: DavKind, row: DavObjectRow, data: string) {
  const reviewed = requiredEtag(row)
  const fingerprint = await groupwareFingerprint()
  return await guardDav(async () => {
    const client = await davClient(kind === 'calendar' ? 'caldav' : 'carddav')
    const response = await client.updateObject({
      url: row.url,
      data,
      etag: reviewed,
      headers: { 'Content-Type': contentTypes[kind] },
    })
    assertOk(kind, response)
    const etag = response.headers.get('etag') || (await currentEtag(kind, row.collection_url, row.url, data))
    await assertGroupwareCurrent(fingerprint)
    const id = await afterWrite(row.collection_id, row.url, data, etag)
    return { ...row, id, data, etag }
  })
}
/** DELETE with If-Match and drop the local row. */
export async function davDelete(kind: DavKind, row: DavObjectRow) {
  return await inCollectionScope(row.collection_id, async () => await remove(kind, row))
}
async function remove(kind: DavKind, row: DavObjectRow) {
  const reviewed = requiredEtag(row)
  const fingerprint = await groupwareFingerprint()
  return await guardDav(async () => {
    const client = await davClient(kind === 'calendar' ? 'caldav' : 'carddav')
    const response = await client.deleteObject({ url: row.url, etag: reviewed })
    // A 404 means it is already gone remotely; the local copy should go too.
    if (response.status !== 404) assertOk(kind, response)
    await assertGroupwareCurrent(fingerprint)
    await db().prepare('DELETE FROM dav_objects WHERE id=?').run(row.id)
    invalidateDavObject(row.id)
    await publishEvent('sync', { source: 'groupware', state: 'success' })
  })
}
