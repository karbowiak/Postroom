import { createDAVClient } from 'tsdav'
import ICAL from 'ical.js'
import { randomUUID } from 'node:crypto'
import { db, safeError, transaction, withLease } from './db'
import { publishEvent } from './events'
import { decodeValue, parseVcard, readFields, unescapeText, type VcardLine } from './vcard'
import { assertGroupwareCurrent, davCredentials, groupwareFingerprint } from './groupware-config'
import {
  listGroupwareAccounts,
  markGroupwareSynced,
  scopedGroupwareAccount,
  servesCalendar,
  servesContacts,
  syncDue,
  withGroupwareAccount,
  type GroupwareAccount,
} from './groupware-accounts'
import { providerFetch } from './outbound-servers'
import { groupwarePreferences } from './groupware-preferences'
import { expandCalendar } from './calendar-expansion'
import type { CalendarEvent } from '../../shared/calendar'
import { parsedDavRows, type DavRow } from './dav-cache'
export { clearDavCache, invalidateDavObject, davParseStats } from './dav-cache'
export async function davClient(
  kind: 'caldav' | 'carddav',
  cloud?: Awaited<ReturnType<typeof davCredentials>>,
) {
  if (cloud === undefined) cloud = await davCredentials(kind)
  if (!cloud) {
    throw new Error(`Connect ${kind === 'caldav' ? 'CalDAV' : 'CardDAV'} in Settings → Groupware first.`)
  }
  return await createDAVClient({
    serverUrl: cloud.url,
    credentials: { username: cloud.user, password: cloud.password },
    authMethod: 'Basic',
    defaultAccountType: kind,
    fetch: providerFetch(cloud.url),
  })
}
/** What an account provides: Nextcloud both, CalDAV calendars, CardDAV contacts. */
function accountServices(account: GroupwareAccount) {
  return (
    [
      ['calendar', 'caldav'],
      ['contacts', 'carddav'],
    ] as const
  ).filter(([kind]) => (kind === 'calendar' ? servesCalendar(account.kind) : servesContacts(account.kind)))
}
/**
 * Synchronizes groupware accounts: the scoped one, the one asked for, the due ones (scheduled runs)
 * or all of them. Each account syncs under its own lease and records its own run.
 */
export async function syncDav(options: { scheduled?: boolean; accountId?: number } = {}) {
  const scoped = scopedGroupwareAccount()
  const all = await listGroupwareAccounts()
  if (!all.length) return { configured: false }
  const defaultMinutes = (await groupwarePreferences()).syncIntervalMinutes
  const accounts = scoped
    ? [scoped]
    : options.accountId
      ? all.filter(account => account.id === options.accountId)
      : options.scheduled
        ? all.filter(account => syncDue(account, defaultMinutes))
        : all
  const results = []
  for (const account of accounts) {
    results.push({
      accountId: account.id,
      ...(await withGroupwareAccount(account, async () => await syncAccount(account))),
    })
  }
  return {
    processed: results.reduce((sum, result) => sum + ('processed' in result ? result.processed : 0), 0),
    errors: results.flatMap(result => ('errors' in result ? result.errors : [])),
    accounts: results,
  }
}
type DavSyncClient = Awaited<ReturnType<typeof davClient>>
/** Replaces one collection's cached objects with the server's, once a complete REPORT succeeded. */
async function storeCollection(
  client: DavSyncClient,
  kind: 'calendar' | 'contacts',
  collection: Parameters<DavSyncClient['fetchCalendarObjects']>[0]['calendar'],
  collectionId: number,
  fingerprint: string,
) {
  const objects =
    kind === 'calendar'
      ? await client.fetchCalendarObjects({ calendar: collection })
      : await client.fetchVCards({ addressBook: collection })
  await assertGroupwareCurrent(fingerprint)
  return await transaction(async () => {
    const seen = new Set<string>()
    for (const object of objects) {
      if (typeof object.data !== 'string') throw new Error('DAV response did not include object content')
      seen.add(object.url)
      await db()
        .prepare(
          `INSERT INTO dav_objects(collection_id,url,etag,data,search_text,synced_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(account_id,url) DO UPDATE SET etag=excluded.etag,data=excluded.data,search_text=excluded.search_text,synced_at=excluded.synced_at`,
        )
        .run(
          collectionId,
          object.url,
          object.etag || null,
          object.data,
          object.data.toLowerCase(),
          new Date().toISOString(),
        )
    }
    const cached = await db()
      .prepare('SELECT id,url FROM dav_objects WHERE collection_id=?')
      .all<{ id: number; url: string }>(collectionId)
    for (const row of cached) {
      if (!seen.has(row.url)) await db().prepare('DELETE FROM dav_objects WHERE id=?').run(row.id)
    }
    await db()
      .prepare('UPDATE dav_collections SET synced_at=? WHERE id=?')
      .run(new Date().toISOString(), collectionId)
    return objects.length
  })
}
async function syncAccount(account: GroupwareAccount) {
  const id = randomUUID()
  return await withLease(
    `sync:dav:${account.id}`,
    async () => {
      const fingerprint = await groupwareFingerprint()
      await db()
        .prepare(
          `INSERT INTO sync_runs(id,source,status,started_at,detail) VALUES(?,'groupware','running',?,?)`,
        )
        .run(id, new Date().toISOString(), account.label)
      await publishEvent('sync', { source: 'groupware', state: 'running' })
      let processed = 0
      const failures: string[] = []
      const services = accountServices(account)
      for (const [kind, service] of services) {
        try {
          const client = await davClient(service)
          const collections =
            kind === 'calendar' ? await client.fetchCalendars() : await client.fetchAddressBooks()
          await assertGroupwareCurrent(fingerprint)
          const urls = new Set(collections.map(collection => collection.url))
          for (const collection of collections) {
            await assertGroupwareCurrent(fingerprint)
            const name = typeof collection.displayName === 'string' ? collection.displayName : kind
            // The server's calendar colour (#RRGGBB, sometimes with alpha); the interface keeps colours distinct.
            const color =
              /^#[0-9a-f]{6}/i.exec(
                String(('calendarColor' in collection && collection.calendarColor) || ''),
              )?.[0] || null
            await db()
              .prepare(
                `INSERT INTO dav_collections(kind,url,name,connection_id,color) VALUES(?,?,?,?,?)
              ON CONFLICT(account_id,url) DO UPDATE SET name=excluded.name,color=excluded.color
              WHERE dav_collections.connection_id=excluded.connection_id`,
              )
              .run(kind, collection.url, name, account.id, color)
            const local = (await db()
              .prepare('SELECT id FROM dav_collections WHERE url=? AND connection_id=?')
              .get(collection.url, account.id)) as {
              id: number
            } | null
            // Two accounts that reach the same collection: the one that found it first keeps it.
            if (!local) {
              failures.push(`${name}: already synchronized through another groupware account`)
              continue
            }
            try {
              processed += await storeCollection(client, kind, collection, local.id, fingerprint)
            } catch (error) {
              failures.push(`${name}: ${safeError(error)}`)
            }
          }
          const cached = (await db()
            .prepare('SELECT id,url FROM dav_collections WHERE kind=? AND connection_id=?')
            .all(kind, account.id)) as {
            id: number
            url: string
          }[]
          await assertGroupwareCurrent(fingerprint)
          await transaction(async () => {
            for (const row of cached) {
              if (!urls.has(row.url)) await db().prepare('DELETE FROM dav_collections WHERE id=?').run(row.id)
            }
          })
        } catch (error) {
          failures.push(`${kind}: ${safeError(error)}`)
        }
      }
      await db()
        .prepare('UPDATE sync_runs SET status=?,finished_at=?,processed=?,error=? WHERE id=?')
        .run(
          failures.length ? 'error' : 'success',
          new Date().toISOString(),
          processed,
          failures.join('; ') || null,
          id,
        )
      await markGroupwareSynced(account.id, failures.join('; ') || null)
      await publishEvent('sync', { source: 'groupware', state: failures.length ? 'error' : 'success' })
      return { processed, errors: failures }
      // The run id owns the lease, so an interrupted run can be recognised and closed later.
    },
    id,
  )
}
type Contact = {
  id: number
  addressBook: string
  addressBookId: number
  name: string
  emails: string[]
  phones: string[]
  organization: string
  note: string
  hasPhoto: boolean
  haystack: string
}
const IMAGE_TYPES: Record<string, string> = {
  JPEG: 'image/jpeg',
  JPG: 'image/jpeg',
  PNG: 'image/png',
  GIF: 'image/gif',
  WEBP: 'image/webp',
}
/**
 * An inline contact photo: vCard 3.0 PHOTO;ENCODING=b;TYPE=JPEG or a vCard 4.0 data: URI. Remote photo URLs
 * are ignored on purpose, so opening a contact never makes the server fetch an arbitrary address.
 */
export function embeddedPhoto(lines: VcardLine[]): {
  type: string
  base64: string
} | null {
  const line = lines.find(item => item.name === 'photo')
  if (!line) return null
  const uri = line.value.match(/^data:(image\/(?:jpeg|png|gif|webp));base64,(.+)$/i)
  if (uri) return { type: uri[1]!.toLowerCase(), base64: uri[2]! }
  const encoding = (line.params.encoding?.[0] || '').toLowerCase()
  if (encoding !== 'b' && encoding !== 'base64') return null
  const declared = (line.params.type?.[0] || 'JPEG').toUpperCase().replace(/^IMAGE\//, '')
  const type = IMAGE_TYPES[declared]
  return type && line.value ? { type, base64: line.value.replace(/\s+/g, '') } : null
}
async function contactData(id: number) {
  return (await db()
    .prepare(
      `SELECT o.data,o.etag FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE o.id=? AND c.kind='contacts'`,
    )
    .get(id)) as
    | {
        data: string
        etag: string | null
      }
    | undefined
}
export async function contactPhoto(id: number) {
  const row = await contactData(id)
  const photo = row && embeddedPhoto(parseVcard(row.data))
  return photo ? { type: photo.type, bytes: Buffer.from(photo.base64, 'base64'), etag: row!.etag } : null
}
/** The display summary every list and lookup uses. */
function summarize(lines: VcardLine[]) {
  const text = (name: string) => unescapeText(lines.find(line => line.name === name)?.value || '')
  const all = (name: string) => lines.filter(line => line.name === name).map(line => unescapeText(line.value))
  const org = lines.find(line => line.name === 'org')
  return {
    name: text('fn'),
    emails: all('email'),
    phones: all('tel'),
    organization: org ? decodeValue(org.value, 'structured').filter(Boolean).join(', ') : '',
    note: text('note'),
    hasPhoto: !!embeddedPhoto(lines),
  }
}
/** One contact with every editable property, for the detail card and the editor. */
export async function contactCard(id: number) {
  const row = await db()
    .prepare(
      `SELECT o.id,o.data,o.etag,o.collection_id,c.name AS collection FROM dav_objects o
       JOIN dav_collections c ON c.id=o.collection_id WHERE o.id=? AND c.kind='contacts'`,
    )
    .get<DavRow & { data: string }>(id)
  if (!row) return null
  const lines = parseVcard(row.data)
  const summary = {
    id: row.id,
    addressBook: row.collection,
    addressBookId: row.collection_id,
    ...summarize(lines),
    version: row.etag || '',
  }
  return { ...summary, displayName: summary.name, fields: readFields(lines) }
}
export async function listContacts(query = '', limit = 50, offset = 0) {
  const rows = (await db()
    .prepare(
      `SELECT o.id,o.etag,o.synced_at,o.collection_id,c.name AS collection FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE c.kind='contacts' ORDER BY o.id`,
    )
    .all()) as DavRow[]
  const needle = query.toLowerCase()
  const result: (Omit<Contact, 'haystack'> & {
    version: string
  })[] = []
  const errors: number[] = []
  const parsed = parsedDavRows(
    rows,
    row => `contact:${row.collection}`,
    (row, data) => {
      const { hasPhoto, ...details } = summarize(parseVcard(data))
      const parsed = {
        id: row.id,
        addressBook: row.collection,
        addressBookId: row.collection_id,
        ...details,
      }
      return { ...parsed, hasPhoto, haystack: JSON.stringify(parsed).toLowerCase() }
    },
  )
  for await (const item of parsed) {
    const { row } = item
    if (item.ok) {
      const { haystack, ...contact } = item.value
      // The etag versions the photo URL, so an edited photo is never served from the browser cache.
      if (!needle || haystack.includes(needle)) result.push({ ...contact, version: row.etag || '' })
    } else {
      errors.push(row.id)
    }
  }
  return {
    contacts: result.slice(offset, offset + limit),
    total: result.length,
    nextOffset: result.length > offset + limit ? offset + limit : null,
    malformedObjectIds: errors,
  }
}
export async function calendarEvents(
  start: string,
  end: string,
  query = '',
  calendarId?: number,
  limit = 100,
  offset = 0,
  objectId?: number,
) {
  const from = new Date(start)
  const to = new Date(end)
  if (!Number.isFinite(+from) || !Number.isFinite(+to) || from >= to || +to - +from > 366 * 86400000) {
    throw new Error('Provide a valid time range of at most 366 days')
  }
  const rows = (await db()
    .prepare(
      `SELECT o.id,o.etag,o.synced_at,o.collection_id,c.name AS collection FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE c.kind='calendar' ${calendarId ? 'AND c.id=?' : ''} ${objectId ? 'AND o.id=?' : ''}`,
    )
    .all(...(calendarId ? [calendarId] : []), ...(objectId ? [objectId] : []))) as DavRow[]
  const events: CalendarEvent[] = []
  const warnings: string[] = []
  const parsed = parsedDavRows(
    rows,
    () => 'ical',
    (_row, data) => ICAL.parse(data) as unknown[],
  )
  for await (const item of parsed) {
    const { row } = item
    try {
      if (!item.ok) throw new Error('Invalid calendar data')
      const result = expandCalendar(row, item.value, { from, to, query: query.toLowerCase() })
      for (const event of result.events) events.push(event)
      for (const warning of result.warnings) warnings.push(warning)
    } catch {
      warnings.push(`Could not parse calendar object ${row.id}`)
    }
  }
  events.sort((a, b) => a.start.localeCompare(b.start))
  return {
    events: events.slice(offset, offset + limit),
    total: events.length,
    nextOffset: events.length > offset + limit ? offset + limit : null,
    warnings,
  }
}
