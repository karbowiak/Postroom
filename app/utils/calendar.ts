// Calendar day math works on 'YYYY-MM-DD' keys so server and browser agree regardless of local timezone.
export type CalendarEvent = {
  id: string
  objectId: number
  calendar: string
  summary: string
  description: string
  location: string
  start: string
  end: string
  allDay: boolean
  floating: boolean
  timezone: string
  /** Present once the server supports editing: the owning calendar and whether this repeats. */
  calendarId?: number
  recurring?: boolean
}

const calendarZone = 'Europe/Copenhagen'
const months = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const formatters = new Map<string, Intl.DateTimeFormat>()

function zonedParts(date: Date, zone: string) {
  if (!formatters.has(zone)) {
    formatters.set(
      zone,
      new Intl.DateTimeFormat('en-GB', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }),
    )
  }
  const p = Object.fromEntries(
    formatters
      .get(zone)!
      .formatToParts(date)
      .map(part => [part.type, part.value]),
  )
  return { day: `${p.year}-${p.month}-${p.day}`, clock: `${p.hour}:${p.minute}` }
}
/** Day key and wall-clock time of an event boundary; all-day values have no clock. */
export function eventMoment(value: string) {
  if (!value.includes('T')) return { day: value.slice(0, 10), clock: '' }
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
  return zonedParts(new Date(zoned ? value : `${value}Z`), zoned ? calendarZone : 'UTC')
}
export function todayKey() {
  return zonedParts(new Date(), calendarZone).day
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
  return `${Number(day.slice(8, 10))} ${months[Number(day.slice(5, 7)) - 1]!.slice(0, 3)}`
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
    const shown = zonedParts(new Date(guess), calendarZone)
    guess += target - Date.parse(`${shown.day}T${shown.clock}:00Z`)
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
