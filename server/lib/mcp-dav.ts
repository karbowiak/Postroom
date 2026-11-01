import ICAL from 'ical.js'
import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { db } from './db'
import { contactCard } from './dav'
import { davCreate, davDelete, davObject, davUpdate, type DavKind } from './dav-write'
import { parseVcard, readFields } from './vcard'
import { creationCollectionId, preferredCollectionId } from './groupware-preferences'
export async function davCollections(kind: DavKind) {
  return {
    defaultCollectionId: await preferredCollectionId(kind),
    collections: await db()
      .prepare(
        `SELECT c.id,c.name,c.synced_at,COUNT(o.id) AS "objectCount",c.connection_id AS "accountId",
       g.label AS "accountLabel",g.kind AS "accountKind" FROM dav_collections c
     LEFT JOIN groupware_accounts g ON g.account_id=c.account_id AND g.id=c.connection_id
     LEFT JOIN dav_objects o ON o.account_id=c.account_id AND o.collection_id=c.id
     WHERE c.kind=? GROUP BY c.account_id,c.id,g.label,g.kind ORDER BY g.label,c.name,c.id`,
      )
      .all(kind),
  }
}
export async function readDavObject(kind: DavKind, id: number) {
  const row = await davObject(id, kind)
  const metadata = { id: row.id, collectionId: row.collection_id, etag: row.etag, data: row.data }
  if (kind === 'contacts') {
    return { ...metadata, contact: await contactCard(id), fields: readFields(parseVcard(row.data)) }
  }
  return { ...metadata, components: new ICAL.Component(ICAL.parse(row.data)).toJSON() }
}
export async function requireDavVersion(kind: DavKind, id: number, etag: string) {
  const row = await davObject(id, kind)
  if (!row.etag || row.etag !== etag) {
    throw createError({
      statusCode: 409,
      message: 'This item changed or has no version. Synchronize and read it again before editing.',
    })
  }
  return row
}
export function validateDavData(kind: DavKind, data: string, previous?: string) {
  if (kind === 'calendar') {
    const root = new ICAL.Component(ICAL.parse(data))
    const items = root
      .getAllSubcomponents()
      .filter(component => ['vevent', 'vtodo', 'vjournal'].includes(component.name))
    const uids = new Set(items.map(item => String(item.getFirstPropertyValue('uid') || '')))
    if (root.name !== 'vcalendar' || !items.length || uids.size !== 1 || uids.has('')) {
      throw createError({
        statusCode: 400,
        message:
          'Supply one VCALENDAR object with one UID and optional recurrence exceptions/VTIMEZONE components.',
      })
    }
    if (previous) {
      const original = new ICAL.Component(ICAL.parse(previous))
        .getAllSubcomponents()
        .find(part => ['vevent', 'vtodo', 'vjournal'].includes(part.name))
      if (!uids.has(String(original?.getFirstPropertyValue('uid')))) {
        throw createError({ statusCode: 400, message: 'Preserve the existing calendar UID.' })
      }
    }
    return
  }
  const begins = data.match(/^BEGIN:VCARD\s*$/gim) || []
  const ends = data.match(/^END:VCARD\s*$/gim) || []
  const lines = parseVcard(data)
  const value = (name: string) => lines.find(line => line.name === name)?.value
  if (
    begins.length !== 1 ||
    ends.length !== 1 ||
    !['3.0', '4.0'].includes(value('version') || '') ||
    !value('uid') ||
    !value('fn')
  ) {
    throw createError({ statusCode: 400, message: 'Supply exactly one vCard 3.0/4.0 with UID and FN.' })
  }
  if (previous && value('uid') !== parseVcard(previous).find(line => line.name === 'uid')?.value) {
    throw createError({ statusCode: 400, message: 'Preserve the existing contact UID.' })
  }
}
export async function putDavObject(
  kind: DavKind,
  input: {
    collectionId?: number
    id?: number
    etag?: string
    data: string
  },
) {
  if (input.id) {
    if (!input.etag || input.collectionId) {
      throw createError({ statusCode: 400, message: 'Updates require id and etag; omit collectionId.' })
    }
    const row = await requireDavVersion(kind, input.id, input.etag)
    validateDavData(kind, input.data, row.data)
    await davUpdate(kind, row, input.data)
    return await readDavObject(kind, row.id)
  }
  if (input.etag) {
    throw createError({ statusCode: 400, message: 'Creation must omit id and etag.' })
  }
  validateDavData(kind, input.data)
  const id = await davCreate(
    kind,
    await creationCollectionId(kind, input.collectionId),
    `${randomUUID()}.${kind === 'calendar' ? 'ics' : 'vcf'}`,
    input.data,
  )
  return await readDavObject(kind, id)
}
export async function deleteDavObject(kind: DavKind, id: number, etag: string) {
  await davDelete(kind, await requireDavVersion(kind, id, etag))
  return { deleted: true, id }
}
export async function searchDavObjects(
  kind: DavKind,
  query: string,
  collectionId: number | undefined,
  limit: number,
  offset: number,
) {
  const needle = `%${query.toLowerCase().replace(/[\\%_]/g, match => `\\${match}`)}%`
  const where = `c.kind=? AND (?::bigint IS NULL OR c.id=?) AND o.search_text LIKE ? ESCAPE '\\'`
  const params = [kind, collectionId ?? null, collectionId ?? null, needle]
  const rows = await db()
    .prepare(
      `SELECT o.id,o.etag,c.id AS "collectionId",c.name AS collection,o.synced_at FROM dav_objects o
    JOIN dav_collections c ON c.id=o.collection_id WHERE ${where} ORDER BY o.id LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset)
  const total = (
    (await db()
      .prepare(
        `SELECT COUNT(*) AS n FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE ${where}`,
      )
      .get(...params)) as {
      n: number
    }
  ).n
  return { objects: rows, total, nextOffset: offset + limit < total ? offset + limit : null }
}
