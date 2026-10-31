import { createDAVClient } from 'tsdav'
import ICAL from 'ical.js'
import { randomUUID } from 'node:crypto'
import { db, safeError, transaction, withLease } from './db'
import { credentials } from './accounts'
import { accountContext } from './account-context'
import { publishEvent } from './events'

export async function davClient(kind: 'caldav' | 'carddav', cloud = credentials().nextcloud) {
  if (!cloud) throw new Error('Connect Nextcloud in Settings first.')
  return createDAVClient({
    serverUrl: cloud.url,
    credentials: { username: cloud.user, password: cloud.password },
    authMethod: 'Basic',
    defaultAccountType: kind,
  })
}

export async function syncDav() {
  if (!credentials().nextcloud) return { configured: false }
  return withLease('sync:dav', async () => {
    const id = randomUUID()
    db()
      .prepare(`INSERT INTO sync_runs(id,source,status,started_at) VALUES(?,'nextcloud','running',?)`)
      .run(id, new Date().toISOString())
    publishEvent('sync', { source: 'nextcloud', state: 'running' })
    let processed = 0
    const failures: string[] = []
    for (const kind of ['calendar', 'contacts'] as const) {
      try {
        const client = await davClient(kind === 'calendar' ? 'caldav' : 'carddav')
        const collections =
          kind === 'calendar' ? await client.fetchCalendars() : await client.fetchAddressBooks()
        const urls = new Set(collections.map(collection => collection.url))
        for (const collection of collections) {
          const name = typeof collection.displayName === 'string' ? collection.displayName : kind
          db()
            .prepare(
              `INSERT INTO dav_collections(kind,url,name) VALUES(?,?,?) ON CONFLICT(url) DO UPDATE SET name=excluded.name`,
            )
            .run(kind, collection.url, name)
          const local = db().prepare('SELECT id FROM dav_collections WHERE url=?').get(collection.url) as {
            id: number
          }
          try {
            const objects =
              kind === 'calendar'
                ? await client.fetchCalendarObjects({ calendar: collection })
                : await client.fetchVCards({ addressBook: collection })
            // Only remove absent objects after a complete successful REPORT for this collection.
            transaction(() => {
              const seen = new Set<string>()
              for (const object of objects) {
                if (typeof object.data !== 'string') {
                  throw new Error('DAV response did not include object content')
                }
                seen.add(object.url)
                db()
                  .prepare(
                    `INSERT INTO dav_objects(collection_id,url,etag,data,search_text,synced_at) VALUES(?,?,?,?,?,?)
                  ON CONFLICT(url) DO UPDATE SET etag=excluded.etag,data=excluded.data,search_text=excluded.search_text,synced_at=excluded.synced_at`,
                  )
                  .run(
                    local.id,
                    object.url,
                    object.etag || null,
                    object.data,
                    object.data.toLowerCase(),
                    new Date().toISOString(),
                  )
                processed++
              }
              const cached = db()
                .prepare('SELECT id,url FROM dav_objects WHERE collection_id=?')
                .all(local.id) as { id: number; url: string }[]
              for (const row of cached) {
                if (!seen.has(row.url)) db().prepare('DELETE FROM dav_objects WHERE id=?').run(row.id)
              }
              db()
                .prepare('UPDATE dav_collections SET synced_at=? WHERE id=?')
                .run(new Date().toISOString(), local.id)
            })
          } catch (error) {
            failures.push(`${name}: ${safeError(error)}`)
          }
        }
        const cached = db().prepare('SELECT id,url FROM dav_collections WHERE kind=?').all(kind) as {
          id: number
          url: string
        }[]
        transaction(() => {
          for (const row of cached) {
            if (!urls.has(row.url)) db().prepare('DELETE FROM dav_collections WHERE id=?').run(row.id)
          }
        })
      } catch (error) {
        failures.push(`${kind}: ${safeError(error)}`)
      }
    }
    db()
      .prepare('UPDATE sync_runs SET status=?,finished_at=?,processed=?,error=? WHERE id=?')
      .run(
        failures.length ? 'error' : 'success',
        new Date().toISOString(),
        processed,
        failures.join('; ') || null,
        id,
      )
    publishEvent('sync', { source: 'nextcloud', state: failures.length ? 'error' : 'success' })
    return { processed, errors: failures }
  })
}

type DavRow = {
  id: number
  collection: string
  collection_id: number
  etag: string | null
  synced_at: string
}
type DavData = { data: string }

// Parsed objects are cached per account and object, and stay valid while the object's etag and synced_at
// are unchanged (a sync rewrites both). The cache is bounded and rebuilt on demand.
const CACHE_LIMIT = 20_000
const parseCache = new Map<string, { stamp: string; value: unknown }>()
export const davParseStats = { parses: 0 }
export function clearDavCache() {
  parseCache.clear()
  davParseStats.parses = 0
}
export function invalidateDavObject(id: number) {
  for (const key of parseCache.keys()) if (key.endsWith(`:${id}`)) parseCache.delete(key)
}
function cached<T>(kind: string, row: DavRow, parse: (data: string) => T): T {
  const key = `${accountContext().accountId ?? ''}:${kind}:${row.id}`
  const stamp = `${row.etag ?? ''}|${row.synced_at}`
  const hit = parseCache.get(key)
  if (hit && hit.stamp === stamp) return hit.value as T
  const object = db().prepare('SELECT data FROM dav_objects WHERE id=?').get(row.id) as DavData | undefined
  if (!object) throw new Error('DAV object disappeared')
  davParseStats.parses++
  const value = parse(object.data)
  if (parseCache.size >= CACHE_LIMIT) parseCache.clear()
  parseCache.set(key, { stamp, value })
  return value
}

type Contact = {
  id: number
  addressBook: string
  name: string
  emails: string[]
  phones: string[]
  organization: string
  note: string
  haystack: string
}

export function listContacts(query = '', limit = 50, offset = 0) {
  const rows = db()
    .prepare(
      `SELECT o.id,o.etag,o.synced_at,o.collection_id,c.name AS collection FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE c.kind='contacts' ORDER BY o.id`,
    )
    .all() as DavRow[]
  const needle = query.toLowerCase()
  const result: Omit<Contact, 'haystack'>[] = []
  const errors: number[] = []
  for (const row of rows) {
    try {
      const { haystack, ...contact } = cached(`contact:${row.collection}`, row, data => {
        const card = new ICAL.Component(ICAL.parse(data))
        const parsed = {
          id: row.id,
          addressBook: row.collection,
          name: String(card.getFirstPropertyValue('fn') || ''),
          emails: card.getAllProperties('email').map(p => String(p.getFirstValue())),
          phones: card.getAllProperties('tel').map(p => String(p.getFirstValue())),
          organization: String(card.getFirstPropertyValue('org') || ''),
          note: String(card.getFirstPropertyValue('note') || ''),
        }
        return { ...parsed, haystack: JSON.stringify(parsed).toLowerCase() }
      })
      if (!needle || haystack.includes(needle)) result.push(contact)
    } catch {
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

export function calendarEvents(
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
  if (!Number.isFinite(+from) || !Number.isFinite(+to) || from >= to || +to - +from > 366 * 86400_000) {
    throw new Error('Provide a valid time range of at most 366 days')
  }
  const rows = db()
    .prepare(
      `SELECT o.id,o.etag,o.synced_at,o.collection_id,c.name AS collection FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE c.kind='calendar' ${calendarId ? 'AND c.id=?' : ''} ${objectId ? 'AND o.id=?' : ''}`,
    )
    .all(...(calendarId ? [calendarId] : []), ...(objectId ? [objectId] : [])) as DavRow[]
  const events: any[] = []
  const warnings: string[] = []
  for (const row of rows) {
    try {
      const component = new ICAL.Component(cached('ical', row, data => ICAL.parse(data) as unknown[]))
      for (const tz of component.getAllSubcomponents('vtimezone')) {
        ICAL.TimezoneService.register(new ICAL.Timezone(tz))
      }
      const parts = component.getAllSubcomponents('vevent')
      const masters = parts.filter(part => !part.hasProperty('recurrence-id'))
      for (const part of masters) {
        const event = new ICAL.Event(part)
        if (part.getFirstPropertyValue('status') === 'CANCELLED') continue
        const exceptions = parts
          .filter(p => p.hasProperty('recurrence-id') && p.getFirstPropertyValue('uid') === event.uid)
          .map(p => new ICAL.Event(p))
        for (const exception of exceptions) event.relateException(exception)
        const add = (occurrenceStart: any, occurrenceEnd: any, instance: any) => {
          const first = occurrenceStart.toJSDate()
          const last = occurrenceEnd.toJSDate()
          if (
            last <= from ||
            first >= to ||
            instance.component.getFirstPropertyValue('status') === 'CANCELLED'
          ) {
            return
          }
          if (
            query &&
            !`${instance.summary} ${instance.description} ${instance.location}`
              .toLowerCase()
              .includes(query.toLowerCase())
          ) {
            return
          }
          const floating = occurrenceStart.zone?.tzid === 'floating' && !occurrenceStart.isDate
          events.push({
            id: `${row.id}:${occurrenceStart.toString()}`,
            objectId: row.id,
            calendarId: row.collection_id,
            recurring: event.isRecurring(),
            uid: event.uid,
            calendar: row.collection,
            summary: instance.summary || '',
            description: instance.description || '',
            location: instance.location || '',
            start: occurrenceStart.isDate || floating ? occurrenceStart.toString() : first.toISOString(),
            end: occurrenceEnd.isDate || floating ? occurrenceEnd.toString() : last.toISOString(),
            allDay: occurrenceStart.isDate,
            timezone: occurrenceStart.zone?.tzid || 'floating',
            floating,
          })
        }
        if (event.isRecurring()) {
          const iterator = event.iterator()
          let count = 0
          let occurrence
          while ((occurrence = iterator.next())) {
            // Guard corrupt or pathological recurrence rules, and disclose truncation explicitly.
            if (++count > 100_000) {
              warnings.push(`Recurrence expansion limit reached for object ${row.id}`)
              break
            }
            if (occurrence.toJSDate() >= to) break
            const details = event.getOccurrenceDetails(occurrence)
            // Exceptions are handled independently below: a future occurrence may have moved into this range.
            if (details.item === event) add(details.startDate, details.endDate, details.item)
          }
          for (const exception of exceptions) add(exception.startDate, exception.endDate, exception)
        } else {
          add(event.startDate, event.endDate, event)
        }
      }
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
