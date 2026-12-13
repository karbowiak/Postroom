// Calendar fixtures: synthetic data in the contract's shapes and the routes that serve it.
// Two CalDAV accounts, "Home cloud" (service 1) and "Office calendars" (service 3), with events
// spread over December 2026 as in the reference screenshot (docs/screenshots/calendar-light.png).
import type { Schemas } from '../api/client'
import { FixtureError } from './server/router'
import type { Routes } from './server/router'
import type { FixtureStore } from './store'

type Occurrence = Schemas['DavCalendarOccurrence']
type DavObject = Schemas['DavObject']
type DavObjectDetail = Schemas['DavObjectDetail']

/** One stored event: the fields the routes need to build objects and occurrences. */
export interface FixtureEvent {
  objectId: number
  calendarId: number
  uid: string
  etag: string
  summary: string
  description: string
  location: string
  /** 'YYYY-MM-DD' for all-day events (end exclusive), else a UTC instant ('…Z'), an hour before the Copenhagen wall time it shows at in winter. */
  start: string
  end: string
  allDay: boolean
  /** Its alerts (VALARMs), as the API has them. */
  alerts?: Schemas['DavEventAlert'][]
}

export function seedCalendar(now: number) {
  const synced = Math.floor(now / 1000) - 600
  // No server colors: the UI spreads hues by the golden angle, as the reference screenshot shows.
  const calendars: Schemas['DavCollection'][] = [
    { id: 1, accountId: 11, accountLabel: 'Home cloud', nextcloudAccountId: 10, nextcloudAccountLabel: 'Home cloud', isDefault: true, name: 'Personal', color: null, writable: true, lastSyncedAt: synced, lastError: null },
    { id: 2, accountId: 13, accountLabel: 'Office calendars', nextcloudAccountId: null, nextcloudAccountLabel: null, isDefault: false, name: 'Personal', color: null, writable: true, lastSyncedAt: synced, lastError: null },
    { id: 3, accountId: 13, accountLabel: 'Office calendars', nextcloudAccountId: null, nextcloudAccountLabel: null, isDefault: false, name: 'Work', color: null, writable: true, lastSyncedAt: synced, lastError: null },
  ]
  let objectId = 100
  const event = (calendarId: number, summary: string, start: string, end: string, extra: Partial<FixtureEvent> = {}): FixtureEvent => {
    objectId += 1
    return {
      objectId, calendarId, uid: `fixture-${objectId}@postroom.test`, etag: `"etag-${objectId}-1"`,
      summary, description: '', location: '', start, end, allDay: !start.includes('T'), ...extra,
    }
  }
  const events: FixtureEvent[] = [
    event(3, 'Design review', '2026-12-03T09:00:00Z', '2026-12-03T10:00:00Z', {
      location: 'Room 4, Harbour Office, Example Street 12', description: 'Walk through the new onboarding screens with the product group.',
    }),
    event(3, 'Lunch with Ada', '2026-12-03T11:00:00Z', '2026-12-03T12:00:00Z', { location: 'Café Nordlys' }),
    event(1, 'Dentist', '2026-12-07T09:00:00Z', '2026-12-07T09:45:00Z'),
    event(1, 'Climbing', '2026-12-08T16:00:00Z', '2026-12-08T18:00:00Z', { location: 'Boulders' }),
    event(1, 'Team offsite', '2026-12-09T13:00:00Z', '2026-12-09T16:00:00Z'),
    event(3, 'Quarterly planning', '2026-12-12', '2026-12-13', { description: 'Goals and staffing for the first quarter.' }),
    event(1, "Dinner at Marlow's", '2026-12-15T17:30:00Z', '2026-12-15T20:00:00Z', { location: "Marlow's Kitchen" }),
    event(3, 'Nordic.js conference', '2026-12-17', '2026-12-21', { location: 'Example Congress Centre', description: 'Talks on Thursday and Friday, workshops over the weekend.' }),
    event(3, 'Launch', '2026-12-21T08:00:00Z', '2026-12-21T09:00:00Z', { description: 'Release checklist in the shared folder.' }),
    event(1, 'Train to Stockholm', '2026-12-27T06:12:00Z', '2026-12-27T11:40:00Z', { location: 'Central Station' }),
    event(2, 'Ski trip', '2027-01-12', '2027-01-16', { location: 'Fjellby Lodge' }),
    event(3, 'Board meeting', '2027-01-14T12:00:00Z', '2027-01-14T14:00:00Z'),
  ]
  return { calendars, events, nextObjectId: objectId + 1 }
}

// ── Shapes ─────────────────────────────────────────────────────────────────

const icsDate = (value: string, allDay: boolean) =>
  allDay ? value.replaceAll('-', '') : value.replace(/[-:]/g, '').replace(/\.\d+/, '')

function raw(event: FixtureEvent) {
  const kind = event.allDay ? ';VALUE=DATE' : ''
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Postroom fixtures//EN', 'BEGIN:VEVENT',
    `UID:${event.uid}`,
    `DTSTART${kind}:${icsDate(event.start, event.allDay)}`,
    `DTEND${kind}:${icsDate(event.end, event.allDay)}`,
    `SUMMARY:${event.summary}`,
    ...(event.location ? [`LOCATION:${event.location}`] : []),
    ...(event.description ? [`DESCRIPTION:${event.description.replace(/\n/g, '\\n')}`] : []),
    ...(event.alerts ?? []).flatMap(alert => ['BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${event.summary}`, trigger(alert), 'END:VALARM']),
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n')
}

/** An alert's TRIGGER line, as the backend writes it (src/dav/alerts.rs). */
function trigger(alert: Schemas['DavEventAlert']) {
  if (alert.at) return `TRIGGER;VALUE=DATE-TIME:${alert.at.replace(/[-:]/g, '')}`
  const seconds = alert.offset ?? 0
  let rest = Math.abs(seconds)
  const days = Math.floor(rest / 86400)
  rest %= 86400
  const time = [[3600, 'H'], [60, 'M'], [1, 'S']].reduce((out, [size, unit]) => {
    if (rest < (size as number)) return out
    const count = Math.floor(rest / (size as number))
    rest %= size as number
    return out + count + unit
  }, '')
  const duration = seconds === 0 ? 'PT0S' : `${seconds < 0 ? '-' : ''}P${days ? days + 'D' : ''}${time ? 'T' + time : ''}`
  return `TRIGGER${alert.fromEnd ? ';RELATED=END' : ''}:${duration}`
}

function calendarOf(store: FixtureStore, id: number) {
  return store.calendar.calendars.find(calendar => calendar.id === id)
}

function toObject(store: FixtureStore, event: FixtureEvent): DavObject {
  return {
    id: event.objectId,
    collection_id: event.calendarId,
    collection_name: calendarOf(store, event.calendarId)?.name ?? '',
    etag: event.etag,
    summary: {
      title: event.summary,
      uid: event.uid,
      fields: {
        kind: 'calendar', component: 'VEVENT', recurring: false, status: null, duration: null,
        location: event.location || null,
        start: { value: icsDate(event.start, event.allDay), tzid: null },
        end: { value: icsDate(event.end, event.allDay), tzid: null },
      },
    },
  }
}

function toDetail(store: FixtureStore, event: FixtureEvent): DavObjectDetail {
  return { ...toObject(store, event), raw: raw(event) }
}

function toOccurrence(store: FixtureStore, event: FixtureEvent): Occurrence {
  return {
    id: `${event.objectId}:${event.start}`,
    objectId: event.objectId,
    calendarId: event.calendarId,
    calendar: calendarOf(store, event.calendarId)?.name ?? '',
    uid: event.uid,
    etag: event.etag,
    summary: event.summary,
    description: event.description,
    location: event.location,
    start: event.start,
    end: event.end,
    allDay: event.allDay,
    timezone: event.allDay ? 'floating' : 'UTC',
    floating: false,
    recurring: false,
    alerts: event.alerts ?? [],
  }
}

/** Seconds since the epoch of a boundary: all-day dates count from UTC midnight. */
const instant = (value: string) => Date.parse(value.includes('T') ? value : `${value}T00:00:00Z`)

function matches(event: FixtureEvent, query?: string) {
  const text = (query ?? '').trim().toLowerCase()
  return !text || `${event.summary} ${event.description} ${event.location}`.toLowerCase().includes(text)
}

/** Timed values as the backend writes them: whole seconds in UTC with a Z. */
function normalizeTime(value: string, allDay: boolean) {
  if (allDay) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new FixtureError(400, 'All-day events use YYYY-MM-DD dates.')
    return value
  }
  const time = Date.parse(value)
  if (!Number.isFinite(time)) throw new FixtureError(400, 'Invalid event time.')
  return new Date(time).toISOString().replace(/\.\d+Z$/, 'Z')
}

function checkText(summary: string, location: string, description: string) {
  if (!summary || summary.length > 500 || location.length > 1000 || description.length > 20000) {
    throw new FixtureError(400, 'Invalid event summary, location, or description.')
  }
}

function checkTimes(start: string, end: string) {
  if (instant(end) <= instant(start)) throw new FixtureError(400, 'The event must end after it starts.')
}

/** As the backend checks alerts: at most 16, each within a year of the event, an offset or a time. */
function checkAlerts(alerts: Schemas['DavEventAlert'][] | null | undefined) {
  if (!alerts) return
  if (alerts.length > 16) throw new FixtureError(400, 'An event can have at most 16 alerts.')
  for (const alert of alerts) {
    if ((alert.offset == null) === !alert.at) throw new FixtureError(400, 'An alert has either an offset or a time.')
    if (alert.offset != null && Math.abs(alert.offset) > 366 * 86400) throw new FixtureError(400, 'An alert can be at most a year before or after its event.')
  }
}

function writableCalendar(store: FixtureStore, id: number) {
  const calendar = calendarOf(store, id)
  if (!calendar) throw new FixtureError(404, 'Calendar not found.')
  if (!calendar.writable) throw new FixtureError(403, 'This calendar is read only.')
  return calendar
}

function findEvent(store: FixtureStore, objectId: number) {
  const event = store.calendar.events.find(item => item.objectId === Number(objectId))
  if (!event) throw new FixtureError(404, 'Calendar event not found.')
  return event
}

// ── Routes ─────────────────────────────────────────────────────────────────

export function calendarRoutes(store: FixtureStore): Routes {
  const slice = () => store.calendar
  const queryEvents = (calendarFilter: number | undefined, query: { collectionId?: number; start?: string; end?: string; query?: string; limit?: number; offset?: number; afterId?: number }) => {
    const targetCalendar = calendarFilter ?? query.collectionId
    const inCalendar = (event: FixtureEvent) => targetCalendar === undefined || event.calendarId === targetCalendar
    if (query.start || query.end) {
      if (!query.start || !query.end) throw new FixtureError(400, 'Provide both start and end.')
      const from = Date.parse(query.start)
      const to = Date.parse(query.end)
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new FixtureError(400, 'Invalid calendar range.')
      const events = slice().events
        .filter(event => inCalendar(event) && matches(event, query.query) && instant(event.start) < to && instant(event.end) > from)
        .map(event => toOccurrence(store, event))
        .sort((a, b) => instant(a.start) - instant(b.start) || a.id.localeCompare(b.id))
      const limit = Math.min(Math.max(query.limit ?? 50, 1), 200)
      const offset = query.offset ?? 0
      const next = offset + limit
      return { events: events.slice(offset, next), total: events.length, nextOffset: next < events.length ? next : null, warnings: [] }
    }
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200)
    const offset = query.offset ?? 0
    const events = slice().events
      .filter(event => inCalendar(event) && matches(event, query.query) && event.objectId > (query.afterId ?? 0))
      .map(event => toOccurrence(store, event))
      .sort((a, b) => a.objectId - b.objectId)
    const next = offset + limit
    return { events: events.slice(offset, next), total: events.length, nextOffset: next < events.length ? next : null, warnings: [] }
  }
  return {
    'GET /api/events': ({ query }) => queryEvents(undefined, query),
    'GET /api/calendars/{id}/events': ({ params, query }) => {
      calendarOf(store, Number(params.id)) || (() => { throw new FixtureError(404, 'Calendar not found.') })()
      return queryEvents(Number(params.id), query)
    },
    'GET /api/calendars': () => slice().calendars,
    'GET /api/events/{id}': ({ params }) => {
      const id = String(params.id)
      if (/^\d+$/.test(id)) return toDetail(store, findEvent(store, Number(id)))
      const [objectId, ...rest] = id.split(':')
      const event = findEvent(store, Number(objectId))
      if (rest.join(':') !== event.start) throw new FixtureError(404, 'Calendar occurrence not found.')
      return toOccurrence(store, event)
    },
    // The seeded places and street addresses resolve to fixed synthetic points around one city
    // centre; anything else is missing, as an unknown place is for the real geocoder.
    'GET /api/places': ({ query }) => {
      if (!query.location || query.location.length > 1000) throw new FixtureError(400, 'Use an event location of 1–1000 bytes.')
      const eventIndex = slice().events.findIndex(event => event.location && event.location === query.location)
      const index = eventIndex >= 0 ? eventIndex : query.location.includes(',') ? [...query.location].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 997, 7) : -1
      if (index < 0) return { status: 'missing' }
      const lat = 55.676 + ((index * 37) % 23 - 11) * 0.0021
      const lon = 12.568 + ((index * 53) % 29 - 14) * 0.0027
      return { status: 'found', place: { lat, lon, bbox: [lat - 0.0012, lat + 0.0012, lon - 0.002, lon + 0.002] } }
    },
    'POST /api/events': ({ body }) => {
      const calendarId = body.calendarId ?? slice().calendars.find(calendar => calendar.writable)?.id
      if (!calendarId) throw new FixtureError(409, 'No writable calendar.')
      writableCalendar(store, calendarId)
      const summary = body.summary.trim()
      const location = body.location ?? ''
      const description = body.description ?? ''
      checkText(summary, location, description)
      const start = normalizeTime(body.start, body.allDay)
      const end = normalizeTime(body.end, body.allDay)
      checkTimes(start, end)
      checkAlerts(body.alerts)
      const objectId = slice().nextObjectId++
      const event: FixtureEvent = {
        objectId, calendarId, uid: `fixture-${objectId}@postroom.test`, etag: `"etag-${objectId}-1"`,
        summary, location, description, start, end, allDay: body.allDay, alerts: body.alerts ?? [],
      }
      slice().events.push(event)
      return { event: toDetail(store, event), warning: null }
    },
    'PATCH /api/events/{id}': ({ params, body }) => {
      const event = findEvent(store, params.id)
      writableCalendar(store, event.calendarId)
      const { calendarId, ...changes } = body
      const changed = Object.values(changes).some(value => value !== undefined && value !== null)
      if (!changed && (calendarId === undefined || calendarId === null)) throw new FixtureError(400, 'Provide at least one event field to change.')
      const allDay = changes.allDay ?? event.allDay
      const start = changes.start != null ? normalizeTime(changes.start, allDay) : event.start
      const end = changes.end != null ? normalizeTime(changes.end, allDay) : event.end
      const summary = changes.summary != null ? changes.summary.trim() : event.summary
      const location = changes.location ?? event.location
      const description = changes.description ?? event.description
      checkText(summary, location, description)
      checkTimes(start, end)
      checkAlerts(changes.alerts)
      if (calendarId != null) writableCalendar(store, calendarId)
      const version = Number(event.etag.match(/-(\d+)"$/)?.[1] ?? 1) + 1
      Object.assign(event, {
        summary, location, description, start, end, allDay, alerts: changes.alerts ?? event.alerts,
        calendarId: calendarId ?? event.calendarId, etag: `"etag-${event.objectId}-${version}"`,
      })
      return { event: toDetail(store, event), warning: null }
    },
    // Fixture events do not repeat, so an occurrence delete is refused, as the backend refuses it.
    'DELETE /api/events/{id}': ({ params, query }) => {
      const event = findEvent(store, params.id)
      writableCalendar(store, event.calendarId)
      if (query.occurrence) throw new FixtureError(400, 'The event does not repeat. Delete it without an occurrence.')
      slice().events = slice().events.filter(item => item !== event)
      return { ok: true }
    },
  }
}
