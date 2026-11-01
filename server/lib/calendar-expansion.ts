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
