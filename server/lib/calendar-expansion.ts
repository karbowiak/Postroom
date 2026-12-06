import { createError } from 'h3'
import { db } from './db'
import { parsedDavRows, type DavRow } from './dav-cache'
import ICAL from 'ical.js'
import type { CalendarEvent } from '../../shared/calendar'

type CalendarRow = { id: number; collection_id: number; collection: string }
type Range = { from: Date; to: Date; query: string }

function occurrence(
  row: CalendarRow,
  master: ICAL.Event,
  event: ICAL.Event,
  start: ICAL.Time,
  end: ICAL.Time,
  range: Range,
): CalendarEvent | null {
  const first = start.toJSDate()
  const last = end.toJSDate()
  if (
    last <= range.from ||
    first >= range.to ||
    event.component.getFirstPropertyValue('status') === 'CANCELLED'
  ) {
    return null
  }
  if (
    range.query &&
    !`${event.summary} ${event.description} ${event.location}`.toLowerCase().includes(range.query)
  ) {
    return null
  }
  const floating = start.zone?.tzid === 'floating' && !start.isDate
  return {
    id: `${row.id}:${start.toString()}`,
    objectId: row.id,
    calendarId: row.collection_id,
    recurring: master.isRecurring(),
    uid: master.uid,
    calendar: row.collection,
    summary: event.summary || '',
    description: event.description || '',
    location: event.location || '',
    start: start.isDate || floating ? start.toString() : first.toISOString(),
    end: end.isDate || floating ? end.toString() : last.toISOString(),
    allDay: start.isDate,
    timezone: start.zone?.tzid || 'floating',
    floating,
  }
}

function expandEvent(row: CalendarRow, master: ICAL.Event, exceptions: ICAL.Event[], range: Range) {
  const events: CalendarEvent[] = []
  const warnings: string[] = []
  const add = (event: ICAL.Event, start = event.startDate, end = event.endDate) => {
    const value = occurrence(row, master, event, start, end, range)
    if (value) events.push(value)
  }
  if (!master.isRecurring()) {
    add(master)
    return { events, warnings }
  }
  for (const exception of exceptions) master.relateException(exception)
  const iterator = master.iterator()
  let count = 0
  let next: ICAL.Time | null
  while ((next = iterator.next())) {
    if (++count > 100000) {
      warnings.push(`Recurrence expansion limit reached for object ${row.id}`)
      break
    }
    if (next.toJSDate() >= range.to) break
    const details = master.getOccurrenceDetails(next)
    if (details.item === master) add(master, details.startDate, details.endDate)
  }
  // A future occurrence may have been moved into this range.
  for (const exception of exceptions) add(exception)
  return { events, warnings }
}

/** Pure expansion: cached jCal stays immutable; each call owns its ICAL components. */
export function expandCalendar(row: CalendarRow, data: unknown[], range: Range) {
  const component = new ICAL.Component(data)
  for (const tz of component.getAllSubcomponents('vtimezone')) {
    ICAL.TimezoneService.register(new ICAL.Timezone(tz))
  }
  const parts = component.getAllSubcomponents('vevent')
  const events: CalendarEvent[] = []
  const warnings: string[] = []
  for (const part of parts.filter(item => !item.hasProperty('recurrence-id'))) {
    if (part.getFirstPropertyValue('status') === 'CANCELLED') continue
    const master = new ICAL.Event(part)
    const exceptions = parts
      .filter(item => item.hasProperty('recurrence-id') && item.getFirstPropertyValue('uid') === master.uid)
      .map(item => new ICAL.Event(item))
    const result = expandEvent(row, master, exceptions, range)
    for (const event of result.events) events.push(event)
    for (const warning of result.warnings) warnings.push(warning)
  }
  return { events, warnings }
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

export async function calendarOccurrence(id: string) {
  const separator = id.indexOf(':')
  const objectId = Number(id.slice(0, separator))
  const timestamp = id.slice(separator + 1)
  const center = new Date(
    timestamp.length === 10
      ? timestamp + 'T00:00:00Z'
      : /[zZ]$/.test(timestamp)
        ? timestamp
        : timestamp + 'Z',
  )
  if (!Number.isFinite(+center)) throw createError({ statusCode: 400, message: 'Invalid event timestamp' })
  const result = await calendarEvents(
    new Date(+center - 3 * 86400000).toISOString(),
    new Date(+center + 3 * 86400000).toISOString(),
    '',
    undefined,
    1000,
    0,
    objectId,
  )
  const entry = result.events.find(item => item.id === id)
  if (!entry) throw createError({ statusCode: 404, message: 'Event not found' })
  return entry
}
