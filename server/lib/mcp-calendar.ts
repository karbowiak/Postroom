import ICAL from 'ical.js'
import { z } from 'zod'
import { createError } from 'h3'
import {
  buildEventIcs,
  patchEventIcs,
  parseWhen,
  deleteEvent,
  eventCreateSchema,
  eventPatchSchema,
} from './calendar-write'
import { putDavObject, readDavObject, requireDavVersion } from './mcp-dav'
import { davUpdate } from './dav-write'
const extras = {
  recurrence: z
    .string()
    .min(1)
    .max(1000)
    .nullable()
    .optional()
    .describe(
      'RFC 5545 RRULE without RRULE: prefix; null removes recurrence. Structured timed recurrences use UTC. For DST-aware local recurrences use calendar_object_put with VTIMEZONE.',
    ),
  categories: z.array(z.string().max(200)).max(50).optional(),
  status: z.enum(['TENTATIVE', 'CONFIRMED', 'CANCELLED']).optional(),
  privacy: z.enum(['PUBLIC', 'PRIVATE', 'CONFIDENTIAL']).optional(),
  transparency: z.enum(['OPAQUE', 'TRANSPARENT']).optional(),
  url: z.url().max(2000).nullable().optional(),
  attendees: z
    .array(
      z.object({
        email: z.email(),
        name: z.string().max(200).optional(),
        role: z
          .enum(['REQ-PARTICIPANT', 'OPT-PARTICIPANT', 'CHAIR', 'NON-PARTICIPANT'])
          .default('REQ-PARTICIPANT'),
        status: z
          .enum(['NEEDS-ACTION', 'ACCEPTED', 'DECLINED', 'TENTATIVE', 'DELEGATED'])
          .default('NEEDS-ACTION'),
        rsvp: z.boolean().default(true),
      }),
    )
    .max(100)
    .optional(),
  organizer: z.email().nullable().optional(),
  reminders: z
    .array(z.number().int().min(0).max(525600))
    .max(10)
    .optional()
    .describe('Display reminder minutes before the start; [] removes reminders.'),
}
export const mcpEventCreateSchema = eventCreateSchema.extend(extras)
export const mcpEventPatchSchema = z.object({ ...eventPatchSchema.shape, ...extras }).partial()
type Extras = z.infer<typeof mcpEventPatchSchema>
function replaceProperty(event: ICAL.Component, name: string, value: unknown) {
  if (value === undefined) return
  event.removeAllProperties(name)
  if (value !== null) event.addPropertyWithValue(name, value)
}
function setAttendees(event: ICAL.Component, input: NonNullable<Extras['attendees']>) {
  event.removeAllProperties('attendee')
  for (const value of input) {
    const property = new ICAL.Property('attendee')
    property.setValue(`mailto:${value.email}`)
    if (value.name) property.setParameter('cn', value.name)
    property.setParameter('role', value.role)
    property.setParameter('partstat', value.status)
    property.setParameter('rsvp', value.rsvp ? 'TRUE' : 'FALSE')
    event.addProperty(property)
  }
}
function applyExtras(event: ICAL.Component, input: Extras) {
  if (input.recurrence !== undefined) {
    replaceProperty(event, 'rrule', input.recurrence ? ICAL.Recur.fromString(input.recurrence) : null)
  }
  for (const [key, name] of [
    ['status', 'status'],
    ['privacy', 'class'],
    ['transparency', 'transp'],
    ['url', 'url'],
  ] as const) {
    replaceProperty(event, name, input[key])
  }
  if (input.organizer !== undefined) {
    replaceProperty(event, 'organizer', input.organizer ? `mailto:${input.organizer}` : null)
  }
  if (input.categories) {
    event.removeAllProperties('categories')
    if (input.categories.length) {
      const property = new ICAL.Property('categories')
      property.setValues(input.categories)
      event.addProperty(property)
    }
  }
  if (input.attendees) setAttendees(event, input.attendees)
  if (input.reminders) {
    event.removeAllSubcomponents('valarm')
    for (const minutes of input.reminders) {
      const alarm = new ICAL.Component('valarm')
      alarm.addPropertyWithValue('action', 'DISPLAY')
      alarm.addPropertyWithValue('description', 'Reminder')
      alarm.addPropertyWithValue('trigger', ICAL.Duration.fromSeconds(-minutes * 60))
      event.addSubcomponent(alarm)
    }
  }
}
function parse(data: string) {
  const root = new ICAL.Component(ICAL.parse(data))
  for (const timezone of root.getAllSubcomponents('vtimezone')) {
    ICAL.TimezoneService.register(new ICAL.Timezone(timezone))
  }
  const master = root.getAllSubcomponents('vevent').find(item => !item.hasProperty('recurrence-id'))
  if (!master) {
    throw createError({
      statusCode: 422,
      message: 'This object has no editable VEVENT; use calendar_object_put for tasks or journals.',
    })
  }
  return { root, master }
}
function assertSeriesOccurrence(master: ICAL.Component, when: ICAL.Time) {
  const iterator = new ICAL.Event(master).iterator()
  for (let index = 0; index < 100000; index++) {
    const next = iterator.next()
    if (!next || next.compare(when) > 0) {
      throw createError({
        statusCode: 400,
        message: 'This original start is not an occurrence of the series.',
      })
    }
    if (next.compare(when) === 0) return
  }
  throw createError({
    statusCode: 413,
    message: 'Recurrence expansion exceeded the safety limit. Use a complete reviewed ICS edit instead.',
  })
}
function patchSeries(data: string, patch: Extras) {
  const { root, master } = parse(patchEventIcs(data, patch))
  applyExtras(master, patch)
  if (patch.recurrence === null) {
    for (const name of ['rdate', 'exdate']) master.removeAllProperties(name)
    for (const part of root.getAllSubcomponents('vevent')) {
      if (part.hasProperty('recurrence-id')) root.removeSubcomponent(part)
    }
  }
  return root.toString()
}
function patchInstance(data: string, patch: Extras, occurrence: string) {
  const { root, master } = parse(data)
  if (patch.recurrence !== undefined) {
    throw createError({
      statusCode: 400,
      message: 'Change recurrence on the entire series, not on one occurrence.',
    })
  }
  if (!new ICAL.Event(master).isRecurring()) {
    throw createError({ statusCode: 400, message: 'This event does not recur.' })
  }
  const start = new ICAL.Event(master).startDate
  const when = start.isDate
    ? parseWhen(occurrence, true)
    : start.zone.tzid === 'floating'
      ? ICAL.Time.fromDateTimeString(occurrence)
      : parseWhen(occurrence, false).convertToZone(start.zone)
  const previous = root
    .getAllSubcomponents('vevent')
    .find(
      part =>
        (part.getFirstPropertyValue('recurrence-id') as ICAL.Time | null)?.toUnixTime() === when.toUnixTime(),
    )
  if (!previous) assertSeriesOccurrence(master, when)
  const instance = new ICAL.Component(structuredClone((previous || master).toJSON()))
  for (const name of ['rrule', 'rdate', 'exdate', 'recurrence-id']) instance.removeAllProperties(name)
  if (!previous) {
    const end = when.clone()
    end.addDuration(new ICAL.Event(master).duration)
    instance.updatePropertyWithValue('dtstart', when)
    instance.updatePropertyWithValue('dtend', end)
  }
  const temporary = new ICAL.Component('vcalendar')
  for (const timezone of root.getAllSubcomponents('vtimezone')) {
    temporary.addSubcomponent(new ICAL.Component(structuredClone(timezone.toJSON())))
  }
  temporary.addSubcomponent(instance)
  const changed = parse(patchEventIcs(temporary.toString(), patch)).master
  applyExtras(changed, patch)
  changed.addPropertyWithValue('recurrence-id', when)
  if (when.zone.tzid !== 'UTC' && when.zone.tzid !== 'floating' && !when.isDate) {
    changed.getFirstProperty('recurrence-id')!.setParameter('tzid', when.zone.tzid)
  }
  if (previous) root.removeSubcomponent(previous)
  root.addSubcomponent(changed)
  return root.toString()
}
export function patchMcpEvent(data: string, patch: Extras, occurrence?: string) {
  if (!Object.keys(patch).length) {
    throw createError({ statusCode: 400, message: 'Provide at least one field to change.' })
  }
  return occurrence ? patchInstance(data, patch, occurrence) : patchSeries(data, patch)
}
export async function createMcpEvent(input: z.infer<typeof mcpEventCreateSchema>) {
  const { root, master } = parse(buildEventIcs(input))
  applyExtras(master, input)
  return await putDavObject('calendar', { collectionId: input.calendarId, data: root.toString() })
}
export async function updateMcpEvent(id: number, etag: string, patch: Extras, occurrence?: string) {
  const row = await requireDavVersion('calendar', id, etag)
  await davUpdate('calendar', row, patchMcpEvent(row.data, patch, occurrence))
  return await readDavObject('calendar', id)
}
export async function deleteMcpEvent(id: number, etag: string, occurrence?: string) {
  const row = await requireDavVersion('calendar', id, etag)
  if (occurrence && !new ICAL.Event(parse(row.data).master).isRecurring()) {
    throw createError({
      statusCode: 400,
      message: 'An occurrence was specified for a non-recurring event. Omit it to delete the event.',
    })
  }
  await deleteEvent(row, occurrence)
  return { deleted: true, id, scope: occurrence ? 'occurrence' : 'entire event/series' }
}
