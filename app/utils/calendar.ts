// Calendar day math works on 'YYYY-MM-DD' keys so server and browser agree regardless of local timezone.
import type { CalendarEvent } from '../../shared/calendar'

import { hasTimeZone, months, shortMonth, weekdays, zonedParts } from './time'
export type { CalendarEvent } from '../../shared/calendar'

/** Day key and wall-clock time of an event boundary; all-day values have no clock. */
export function eventMoment(value: string) {
  if (!value.includes('T')) return { day: value.slice(0, 10), clock: '' }
  const zoned = hasTimeZone(value)
  const parts = zoned ? zonedParts(value) : zonedParts(`${value}Z`, 'UTC')
  if (!parts) throw new RangeError('Invalid time value')
  return { day: parts.date, clock: parts.clock }
}
export function todayKey() {
  return zonedParts(Date.now())!.date
}
export function addDays(day: string, count: number) {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + count)
  return date.toISOString().slice(0, 10)
}
export function addMonths(month: string, count: number) {
  const date = new Date(`${month}-01T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + count)
  return date.toISOString().slice(0, 7)
}
export type CalendarSpan = 'day' | 'days' | 'week'
/** The days a time grid shows: one, three from the selected day (phones), or Monday to Sunday. */
export function spanDays(span: CalendarSpan, selected: string) {
  if (span === 'day') return [selected]
  if (span === 'days') return [0, 1, 2].map(count => addDays(selected, count))
  const offset = (new Date(`${selected}T00:00:00Z`).getUTCDay() + 6) % 7
  return Array.from({ length: 7 }, (_, index) => addDays(selected, index - offset))
}
export const spanStep = { day: 1, days: 3, week: 7 } satisfies Record<CalendarSpan, number>
/** -1 or 1 for a sideways swipe that pages the time grid, else 0. */
export function swipePage(dx: number, dy: number) {
  if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 2) return 0
  return dx < 0 ? 1 : -1
}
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
export function eventDays(event: CalendarEvent) {
  const first = eventMoment(event.start).day
  const end = eventMoment(event.end)
  let last = event.allDay || end.clock === '00:00' ? addDays(end.day, -1) : end.day
  if (last < first) last = first
  const days = [first]
  while (days[days.length - 1]! < last && days.length < 62) days.push(addDays(days[days.length - 1]!, 1))
  return days
}
export function eventDuration(event: CalendarEvent) {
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
export function calendarHue(name: string) {
  let hash = 7
  for (const char of name.toLowerCase()) hash = (hash * 37 + char.charCodeAt(0)) % 360
  return hash
}

/**
 * The UTC instant for a wall-clock date and time in Postroom's calendar zone (the inverse of
 * eventMoment). Two passes settle the zone offset across daylight-saving changes.
 */
export function zonedToIso(day: string, clock: string) {
  const target = Date.parse(`${day}T${clock}:00Z`)
  let guess = target
  for (let pass = 0; pass < 2; pass++) {
    const shown = zonedParts(guess)!
    guess += target - Date.parse(`${shown.date}T${shown.clock}:00Z`)
  }
  return new Date(guess).toISOString()
}

/** ISO 8601 week number (Monday weeks; week 1 holds the year's first Thursday). */
export function isoWeek(day: string) {
  const date = new Date(`${day}T00:00:00Z`)
  const thursday = new Date(date)
  thursday.setUTCDate(date.getUTCDate() + 3 - ((date.getUTCDay() + 6) % 7))
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4))
  return (
    1 + Math.round(((+thursday - +firstThursday) / 86400_000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7)
  )
}

export type PlacedCalendarEvent = { event: CalendarEvent; clock: string; continues: boolean }

export function eventTimeRange(event: CalendarEvent) {
  const start = eventMoment(event.start)
  const end = eventMoment(event.end)
  const days = eventDays(event)
  if (event.allDay) {
    return days.length > 1 ? `${shortDay(days[0]!)} – ${shortDay(days.at(-1)!)}` : 'All day'
  }
  return start.day === end.day
    ? `${start.clock} – ${end.clock}`
    : `${shortDay(start.day)} ${start.clock} – ${shortDay(end.day)} ${end.clock}`
}
