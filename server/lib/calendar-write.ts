import ICAL from 'ical.js'
import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import { calendarEvents } from './dav'
import { davCreate, davDelete, davObject, davUpdate, type DavObjectRow } from './dav-write'
import { creationCollectionId } from './groupware-preferences'
import { transferDavObject } from './nextcloud-dav'
import { db } from './db'
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/
export type EventFields = {
  summary: string
  location?: string
  description?: string
  allDay: boolean
  start: string
  end: string
}
export type EventPatch = Partial<EventFields>
function invalid(message: string): never {
  throw createError({ statusCode: 400, message })
}
function realDay(day: string) {
  const parsed = new Date(`${day}T00:00:00Z`)
  return Number.isFinite(+parsed) && parsed.toISOString().startsWith(day)
}
/** Parses 'YYYY-MM-DD' (all-day) or an ISO 8601 date-time with offset (converted to UTC). */
export function parseWhen(value: string, allDay: boolean): ICAL.Time {
  const date = new Date(allDay ? `${value}T00:00:00Z` : value)
  const shape = allDay ? DATE_ONLY : DATE_TIME
  if (!shape.test(value) || !Number.isFinite(+date) || !realDay(value.slice(0, 10))) {
    invalid(allDay ? 'Dates must look like YYYY-MM-DD.' : 'Times must be ISO 8601 with an offset or Z.')
  }
  return allDay ? ICAL.Time.fromDateString(value) : ICAL.Time.fromJSDate(date, true)
}
function assertRange(start: ICAL.Time, end: ICAL.Time) {
  if (end.compare(start) <= 0) invalid('The end must be after the start.')
}
const text = (max: number) => z.string().max(max)
export const eventCreateSchema = z.object({
  calendarId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Destination calendar; omit to use your saved default.'),
  summary: z.string().trim().min(1).max(500),
  location: text(1000).optional(),
  description: text(20000).optional(),
  allDay: z.boolean(),
  start: z.string().max(40),
  end: z.string().max(40),
})
export const eventPatchSchema = z
  .object({
    summary: z.string().trim().min(1).max(500),
    location: text(1000),
    description: text(20000),
    allDay: z.boolean(),
    start: z.string().max(40),
    end: z.string().max(40),
    calendarId: z.number().int().positive().describe('Move the event to this calendar, in any account.'),
  })
  .partial()
  .refine(value => Object.keys(value).length > 0, { message: 'Provide at least one field to change.' })
const stamp = () => ICAL.Time.fromJSDate(new Date(), true)
function setTimes(vevent: ICAL.Component, start: ICAL.Time | null, end: ICAL.Time) {
  vevent.removeAllProperties('dtend')
  vevent.removeAllProperties('duration')
  if (start) {
    vevent.removeAllProperties('dtstart')
    vevent.addPropertyWithValue('dtstart', start)
  }
  vevent.addPropertyWithValue('dtend', end)
}
function setText(vevent: ICAL.Component, name: string, value: string | undefined) {
  if (value === undefined) return
  if (value === '') vevent.removeAllProperties(name)
  else vevent.updatePropertyWithValue(name, value)
}
function bump(vevent: ICAL.Component) {
  const sequence = Number(vevent.getFirstPropertyValue('sequence') || 0)
  vevent.updatePropertyWithValue('sequence', (Number.isFinite(sequence) ? sequence : 0) + 1)
  vevent.updatePropertyWithValue('last-modified', stamp())
  vevent.updatePropertyWithValue('dtstamp', stamp())
}
export function buildEventIcs(input: EventFields, uid = `${randomUUID()}@postroom`): string {
  const start = parseWhen(input.start, input.allDay)
  const end = parseWhen(input.end, input.allDay)
  assertRange(start, end)
  const calendar = new ICAL.Component('vcalendar')
  calendar.addPropertyWithValue('prodid', '-//Postroom//EN')
  calendar.addPropertyWithValue('version', '2.0')
  const vevent = new ICAL.Component('vevent')
  vevent.addPropertyWithValue('uid', uid)
  vevent.addPropertyWithValue('dtstamp', stamp())
  vevent.addPropertyWithValue('created', stamp())
  vevent.addPropertyWithValue('last-modified', stamp())
  setTimes(vevent, start, end)
  vevent.addPropertyWithValue('summary', input.summary)
  setText(vevent, 'location', input.location)
  setText(vevent, 'description', input.description)
  calendar.addSubcomponent(vevent)
  return calendar.toString()
}
function parseCalendar(ics: string) {
  const root = new ICAL.Component(ICAL.parse(ics))
  for (const tz of root.getAllSubcomponents('vtimezone')) {
    ICAL.TimezoneService.register(new ICAL.Timezone(tz))
  }
  const master = root.getAllSubcomponents('vevent').find(part => !part.hasProperty('recurrence-id'))
  if (!master) throw createError({ statusCode: 422, message: 'This calendar item has no editable event.' })
  return { root, master }
}
function sameModeOrConverted(time: ICAL.Time, allDay: boolean): ICAL.Time {
  if (time.isDate === allDay) return time.clone()
  const day = new Date(Date.UTC(time.year, time.month - 1, time.day))
  return allDay ? ICAL.Time.fromDateString(day.toISOString().slice(0, 10)) : ICAL.Time.fromJSDate(day, true)
}
function defaultEnd(start: ICAL.Time, existing: ICAL.Event, allDay: boolean): ICAL.Time {
  const end = start.clone()
  if (existing.startDate.isDate === allDay) end.addDuration(existing.duration)
  else end.addDuration(ICAL.Duration.fromData(allDay ? { days: 1 } : { hours: 1 }))
  return end
}
function derivedEnd(start: ICAL.Time, existing: ICAL.Event, allDay: boolean, startGiven: boolean) {
  if (startGiven) return defaultEnd(start, existing, allDay)
  if (existing.startDate.isDate === allDay) return existing.endDate.clone()
  const converted = sameModeOrConverted(existing.endDate, allDay)
  return converted.compare(start) > 0 ? converted : defaultEnd(start, existing, allDay)
}
function applyPatchTimes(master: ICAL.Component, patch: EventPatch) {
  const existing = new ICAL.Event(master)
  const allDay = patch.allDay ?? existing.startDate.isDate
  const given = patch.start === undefined ? null : parseWhen(patch.start, allDay)
  const start = given ?? sameModeOrConverted(existing.startDate, allDay)
  const end =
    patch.end === undefined ? derivedEnd(start, existing, allDay, !!given) : parseWhen(patch.end, allDay)
  assertRange(start, end)
  const rewriteStart = !!given || allDay !== existing.startDate.isDate
  setTimes(master, rewriteStart ? start : null, end)
}
export function patchEventIcs(ics: string, patch: EventPatch): string {
  const { root, master } = parseCalendar(ics)
  setText(master, 'summary', patch.summary)
  setText(master, 'location', patch.location)
  setText(master, 'description', patch.description)
  if (patch.start !== undefined || patch.end !== undefined || patch.allDay !== undefined) {
    applyPatchTimes(master, patch)
  }
  bump(master)
  return root.toString()
}
function occurrenceTime(occurrence: string, dtstart: ICAL.Time): ICAL.Time {
  if (dtstart.isDate) return parseWhen(occurrence, true)
  if (dtstart.zone?.tzid === 'floating') {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(occurrence)) invalid('Invalid occurrence.')
    return ICAL.Time.fromDateTimeString(occurrence)
  }
  const utc = parseWhen(occurrence, false)
  return dtstart.zone ? utc.convertToZone(dtstart.zone) : utc
}
/** Returns the series with one occurrence excluded, or null when the event does not recur. */
export function excludeOccurrenceIcs(ics: string, occurrence: string): string | null {
  const { root, master } = parseCalendar(ics)
  if (!master.hasProperty('rrule') && !master.hasProperty('rdate')) return null
  const dtstart = master.getFirstPropertyValue('dtstart') as ICAL.Time
  const target = occurrenceTime(occurrence, dtstart)
  const property = new ICAL.Property('exdate')
  property.setValue(target)
  const tzid = dtstart.zone?.tzid
  if (!dtstart.isDate && tzid && tzid !== 'floating' && tzid !== 'UTC') property.setParameter('tzid', tzid)
  master.addProperty(property)
  for (const part of root.getAllSubcomponents('vevent')) {
    const recurrence = part.getFirstPropertyValue('recurrence-id') as ICAL.Time | null
    if (recurrence && recurrence.toUnixTime() === target.toUnixTime()) root.removeSubcomponent(part)
  }
  bump(master)
  return root.toString()
}
/** The first occurrence of an object, in the exact shape calendarEvents() returns. */
export async function eventForObject(objectId: number) {
  const row = await davObject(objectId, 'calendar')
  const start = parseCalendar(row.data).master.getFirstPropertyValue('dtstart') as ICAL.Time
  const first = start.toJSDate().getTime()
  const found = (
    await calendarEvents(
      new Date(first - 2 * 86400000).toISOString(),
      new Date(first + 360 * 86400000).toISOString(),
      '',
      undefined,
      1000,
      0,
      objectId,
    )
  ).events
  if (!found.length) {
    throw createError({ statusCode: 500, message: 'The saved event could not be read back.' })
  }
  return found[0]
}
export async function createEvent(input: z.infer<typeof eventCreateSchema>) {
  const uid = `${randomUUID()}@postroom`
  const ics = buildEventIcs(input, uid)
  const objectId = await davCreate(
    'calendar',
    await creationCollectionId('calendar', input.calendarId),
    `${uid}.ics`,
    ics,
  )
  return await eventForObject(objectId)
}
export async function updateEvent(objectId: number, patch: EventPatch & { calendarId?: number }) {
  const { calendarId, ...changes } = patch
  let row = await davObject(objectId, 'calendar')
  if (Object.keys(changes).length) {
    await davUpdate('calendar', row, patchEventIcs(row.data, changes))
    row = await davObject(objectId, 'calendar')
  }
  const id = calendarId && calendarId !== row.collection_id ? await moveEvent(row, calendarId) : objectId
  return await eventForObject(id)
}
/** Moves the whole event (every occurrence) to another calendar, possibly in another account. */
async function moveEvent(row: DavObjectRow, calendarId: number) {
  if (!row.etag) {
    throw createError({
      statusCode: 409,
      message: 'Synchronize before moving this event; it has no version yet.',
    })
  }
  const result = await transferDavObject('calendar', row.id, row.etag, calendarId, false)
  if ('objectId' in result && typeof result.objectId === 'number') return result.objectId
  const moved = await db()
    .prepare('SELECT id FROM dav_objects WHERE url=?')
    .get<{ id: number }>('destinationUrl' in result ? String(result.destinationUrl) : '')
  if (!moved) {
    throw createError({
      statusCode: 502,
      message: 'The event moved, but has not appeared in its new calendar yet. Refresh in a moment.',
    })
  }
  return moved.id
}
export async function deleteEvent(objectId: number, occurrence?: string) {
  const row: DavObjectRow = await davObject(objectId, 'calendar')
  const series = occurrence ? excludeOccurrenceIcs(row.data, occurrence) : null
  if (series) await davUpdate('calendar', row, series)
  else await davDelete('calendar', row)
  return { ok: true }
}
