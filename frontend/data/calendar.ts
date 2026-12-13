// Calendar day math and colors, ported from the Nuxt reference (app/utils/calendar.ts,
// calendar-colors.ts and collections.ts). Days are 'YYYY-MM-DD' keys, so the math is the same on
// every host. The grids' layout is in data/calendarLayout.ts, event places in data/places.ts.
//
// Times show in the display zone (Europe/Copenhagen, data/time.ts), as in the reference, until the
// backend stores a per-account zone.
import type { Schemas } from '../api/client'
import { oklchToRgba } from '../ui/palette'
import { months } from './format'
import { addDays, daySerial, displayZone, partsClock, partsDay, wallToUtcMs, weekdays, zonedParts } from './time'

export { addDays, weekdays }

export type CalendarEvent = Schemas['DavCalendarOccurrence']
export type CalendarCollection = Schemas['DavCollection']
/** A calendar with its account, directly carried on DavCollection. */
export type CalendarInfo = CalendarCollection
export type PlacedCalendarEvent = { event: CalendarEvent; clock: string; continues: boolean }

export const DISPLAY_ZONE = displayZone

export type EventAlert = Schemas['DavEventAlert']

/** A timed event's alert choices, Apple Calendar's: at the time of the event, then before it (seconds from its start). */
export const timedAlertPresets = [0, -300, -600, -900, -1800, -3600, -7200, -86400, -172800]
/** An all-day event's, from the start of its day: the day itself at 09:00, then a day, two days and a week before at 09:00. */
export const allDayAlertPresets = [32400, -54000, -140400, -572400]

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`

/** A length of time in words: 5400 is "1 hour 30 minutes", 172800 is "2 days". */
export function alertSpan(seconds: number) {
  const parts: string[] = []
  let rest = Math.abs(seconds)
  for (const [size, unit] of [[604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']] as const) {
    if (rest >= size && (size !== 604800 || rest % size === 0)) {
      parts.push(plural(Math.floor(rest / size), unit))
      rest %= size
    }
  }
  if (rest) parts.push(plural(rest, 'second'))
  return parts.join(' ') || '0 minutes'
}

/** What an alert says: "10 minutes before", "At time of event", "1 day before at 09:00", "At the end". */
export function alertLabel(alert: EventAlert, allDay: boolean) {
  if (alert.at) {
    const { day, clock } = eventMoment(alert.at)
    return `On ${shortDayLabel(day)} at ${clock}`
  }
  const offset = alert.offset ?? 0
  if (alert.fromEnd) {
    return offset === 0 ? 'At the end' : `${alertSpan(offset)} ${offset < 0 ? 'before' : 'after'} the end`
  }
  if (allDay) {
    const days = Math.floor(offset / 86400)
    const seconds = offset - days * 86400
    const clock = `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds % 3600 / 60)).padStart(2, '0')}`
    if (days === 0) return `On the day at ${clock}`
    const span = Math.abs(days) % 7 === 0 ? plural(Math.abs(days) / 7, 'week') : plural(Math.abs(days), 'day')
    return `${span} ${days < 0 ? 'before' : 'after'} at ${clock}`
  }
  return offset === 0 ? 'At time of event' : `${alertSpan(offset)} ${offset < 0 ? 'before' : 'after'}`
}

const shortDayLabel = (day: string) => `${Number(day.slice(8, 10))} ${months[Number(day.slice(5, 7)) - 1]!.slice(0, 3)}`

const shortMonth = (month: string) => months[Number(month) - 1]!.slice(0, 3)

/** Day key and wall-clock time of an event boundary; all-day values have no clock. */
export function eventMoment(value: string) {
  if (!value.includes('T')) return { day: value.slice(0, 10), clock: '' }
  // A zoned instant (Z or an offset) shows in the display zone; a floating time as written.
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) throw new RangeError('Invalid time value')
    return wallClock(date.getTime())
  }
  return { day: value.slice(0, 10), clock: value.slice(11, 16) }
}

/** The display zone's day key and clock for an instant. */
function wallClock(time: number) {
  const p = zonedParts(time)!
  return { day: partsDay(p), clock: partsClock(p) }
}

export function todayKey(now: number) {
  return wallClock(now).day
}

export function addMonths(month: string, count: number) {
  const date = new Date(`${month}-01T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + count)
  return date.toISOString().slice(0, 7)
}

export type CalendarSpan = 'day' | 'days' | 'week'
export type CalendarMode = CalendarSpan | 'month'

/** The days a time grid shows: one, three from the selected day (phones), or Monday to Sunday. */
export function spanDays(span: CalendarSpan, selected: string) {
  if (span === 'day') return [selected]
  if (span === 'days') return [0, 1, 2].map(count => addDays(selected, count))
  const offset = (new Date(`${selected}T00:00:00Z`).getUTCDay() + 6) % 7
  return Array.from({ length: 7 }, (_, index) => addDays(selected, index - offset))
}
export const spanStep = { day: 1, days: 3, week: 7 } satisfies Record<CalendarSpan, number>

/** 42 day keys, Monday first, covering the month. */
export function monthGrid(month: string) {
  const first = `${month}-01`
  const offset = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7
  return Array.from({ length: 42 }, (_, index) => addDays(first, index - offset))
}

export function monthLabel(month: string) {
  return `${months[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`
}
export function weekdayOf(day: string) {
  return weekdays[new Date(`${day}T00:00:00Z`).getUTCDay()]!
}
export function dayLabel(day: string) {
  return `${weekdayOf(day)} ${Number(day.slice(8, 10))} ${months[Number(day.slice(5, 7)) - 1]}`
}
export function shortDay(day: string) {
  return `${Number(day.slice(8, 10))} ${shortMonth(day.slice(5, 7))}`
}

/** Every day an event touches. All-day ends and midnight ends are exclusive. */
export function eventDays(event: Pick<CalendarEvent, 'start' | 'end' | 'allDay'>) {
  const first = eventMoment(event.start).day
  const end = eventMoment(event.end)
  let last = event.allDay || end.clock === '00:00' ? addDays(end.day, -1) : end.day
  if (last < first) last = first
  const days = [first]
  while (days[days.length - 1]! < last && days.length < 62) days.push(addDays(days[days.length - 1]!, 1))
  return days
}

export function eventDuration(event: Pick<CalendarEvent, 'start' | 'end' | 'allDay'>) {
  if (event.allDay) {
    const days = eventDays(event).length
    return days > 1 ? `${days} days` : 'All day'
  }
  const minutes = Math.round((Date.parse(event.end) - Date.parse(event.start)) / 60_000)
  if (!Number.isFinite(minutes) || minutes <= 0) return ''
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return [hours && `${hours} h`, rest && `${rest} min`].filter(Boolean).join(' ')
}

/** The UTC instant for a wall-clock date and time in the display zone (the inverse of eventMoment). */
export function zonedToIso(day: string, clock: string) {
  return new Date(wallToUtcMs(Date.parse(`${day}T${clock}:00Z`), displayZone)).toISOString()
}

/** ISO 8601 week number (Monday weeks; week 1 holds the year's first Thursday). */
export function isoWeek(day: string) {
  const date = new Date(`${day}T00:00:00Z`)
  const thursday = new Date(date)
  thursday.setUTCDate(date.getUTCDate() + 3 - ((date.getUTCDay() + 6) % 7))
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4))
  return 1 + Math.round(((+thursday - +firstThursday) / 86400_000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7)
}

export function eventTimeRange(event: CalendarEvent) {
  const start = eventMoment(event.start)
  const end = eventMoment(event.end)
  const days = eventDays(event)
  if (event.allDay) return days.length > 1 ? `${shortDay(days[0]!)} – ${shortDay(days.at(-1)!)}` : 'All day'
  return start.day === end.day
    ? `${start.clock} – ${end.clock}`
    : `${shortDay(start.day)} ${start.clock} – ${shortDay(end.day)} ${end.clock}`
}

/** "Tomorrow" or "In 9 days", counted in whole calendar days from today. */
export function daysUntil(day: string, today: string) {
  const days = Math.round(daySerial(day) - daySerial(today))
  if (days === 1) return 'Tomorrow'
  return days > 1 ? `In ${days} days` : ''
}

/** The end time under a timed event's start: the clock on the same day, else how long it lasts. */
export function endsAt(event: CalendarEvent) {
  if (event.allDay) return ''
  const start = eventMoment(event.start)
  const end = eventMoment(event.end)
  if (end.clock === start.clock && end.day === start.day) return ''
  return end.day === start.day ? end.clock : eventDuration(event)
}

/** Events per day, timed ones after all-day ones, by start time then title. */
export function eventsByDay(events: CalendarEvent[]) {
  const map = new Map<string, PlacedCalendarEvent[]>()
  for (const event of events) {
    const clock = eventMoment(event.start).clock
    eventDays(event).forEach((day, index) => {
      if (!map.has(day)) map.set(day, [])
      map.get(day)!.push({ event, clock: index ? '' : clock, continues: index > 0 })
    })
  }
  for (const list of map.values()) {
    list.sort((a, b) => Number(!!a.clock) - Number(!!b.clock) || a.clock.localeCompare(b.clock) || a.event.summary.localeCompare(b.event.summary))
  }
  return map
}

// ── Calendar colors ─────────────────────────────────────────────────────

/** A hue (0–359) from a calendar name, for events that carry no calendar ID. */
export function calendarHue(name: string) {
  let hash = 7
  for (const char of name.toLowerCase()) hash = (hash * 37 + char.charCodeAt(0)) % 360
  return hash
}

/** The hue (0–359) of a #RRGGBB color, or null for greys and unreadable values. */
export function hexHue(color?: string | null) {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(color || '')
  if (!match) return null
  const [r, g, b] = match.slice(1).map(part => parseInt(part!, 16) / 255) as [number, number, number]
  const max = Math.max(r, g, b)
  const delta = max - Math.min(r, g, b)
  if (delta < 0.08) return null
  const hue = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4
  return Math.round(((hue * 60) % 360) + 360) % 360
}

const distance = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b))

/**
 * A distinct hue for every calendar. Server colors are placed first and kept unless they are too
 * close to one already taken; the rest follow the golden angle.
 */
export function assignCalendarHues(calendars: { id: number; color?: string | null }[]) {
  const hues = new Map<number, number>()
  const taken: number[] = []
  const gap = Math.max(12, Math.min(30, 360 / (calendars.length + 1)))
  const nearest = (hue: number) => Math.min(360, ...taken.map(other => distance(other, hue)))
  const take = (id: number, hue: number) => { hues.set(id, hue); taken.push(hue) }
  for (const calendar of calendars) {
    const hue = hexHue(calendar.color)
    if (hue !== null && nearest(hue) >= gap) take(calendar.id, hue)
  }
  let step = 0
  const next = () => {
    for (let tries = 0; tries < 64; tries++) {
      const candidate = Math.round(210 + step++ * 137.508) % 360
      if (nearest(candidate) >= gap) return candidate
    }
    let best = 0
    for (let candidate = 1; candidate < 360; candidate++) if (nearest(candidate) > nearest(best)) best = candidate
    return best
  }
  for (const calendar of calendars) if (!hues.has(calendar.id)) take(calendar.id, next())
  return hues
}

/**
 * `oklch(L C h / alpha)` as an `rgba()` string: nsh styles take sRGB colors. The reference draws
 * calendar colors as `oklch(68% 0.15 var(--cal-h))`, with alpha for fills.
 */
export function hueColor(hue: number, alpha = 1, lightness = 0.68, chroma = 0.15) {
  return oklchToRgba(lightness, chroma, hue, alpha)
}

/**
 * Calendars or address books in sections per account, like Apple Calendar. A single account gets
 * one untitled section, so its list shows no heading.
 */
export function collectionSections<T extends { accountId?: number | null; accountLabel?: string | null }>(items: T[]) {
  const sections = new Map<string, { label: string; items: T[] }>()
  for (const item of items) {
    const key = String(item.accountId ?? '')
    if (!sections.has(key)) sections.set(key, { label: item.accountLabel || 'Other', items: [] })
    sections.get(key)!.items.push(item)
  }
  const list = [...sections.values()]
  return list.length > 1 ? list : list.map(section => ({ ...section, label: '' }))
}
