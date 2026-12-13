// Canonical date/time helpers, day arithmetic, and cached display-zone formatters.
export const displayZone = 'Europe/Copenhagen'

export const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const
export const shortWeekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
export const pad2 = (value: number) => String(value).padStart(2, '0')

export interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  /** 0 is Sunday. */
  weekday: number
  /** Days since 1970-01-01 in the zone, for comparing calendar days. */
  serial: number
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/** Days since 1970-01-01 for a `YYYY-MM-DD` calendar day. */
export const daySerial = (day: string) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000)

/** Adds `count` calendar days to `YYYY-MM-DD`, returning `YYYY-MM-DD`. */
export const addDays = (day: string, count: number) => new Date((daySerial(day) + count) * 86_400_000).toISOString().slice(0, 10)

/** Formats `{ year, month, day }` as `YYYY-MM-DD`. */
export const partsDay = (p: { year: number; month: number; day: number }) => `${p.year}-${pad2(p.month)}-${pad2(p.day)}`

/** Formats `{ hour, minute }` as `HH:mm`. */
export const partsClock = (p: { hour: number; minute: number }) => `${pad2(p.hour)}:${pad2(p.minute)}`

/** The wall-clock parts of `value` in `zone`. Invalid input gives null. */
export function zonedParts(value: string | number | Date | null | undefined, zone = displayZone): ZonedParts | null {
  const date = value instanceof Date ? value : new Date(value ?? '')
  if (value == null || Number.isNaN(date.getTime())) return null
  let format = formatters.get(zone)
  if (!format) {
    format = new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    formatters.set(zone, format)
  }
  const parts = Object.fromEntries(format.formatToParts(date).map(part => [part.type, part.value]))
  const year = Number(parts.year), month = Number(parts.month), day = Number(parts.day)
  const serial = Math.floor(Date.UTC(year, month - 1, day) / 86_400_000)
  return { year, month, day, hour: Number(parts.hour) % 24, minute: Number(parts.minute), weekday: new Date(serial * 86_400_000).getUTCDay(), serial }
}

/** "09:18" in the display zone (or a named `zone`). */
export function zonedClock(value: string | number | Date | null | undefined, zone = displayZone) {
  const p = zonedParts(value, zone)
  return p ? partsClock(p) : ''
}

/** Resolves a wall time (encoded as UTC ms) in `zone` to an actual UTC epoch ms (two passes handle DST transitions). */
export function wallToUtcMs(wallUtcMs: number, zone = displayZone) {
  let guess = wallUtcMs
  for (let pass = 0; pass < 2; pass++) {
    const shown = zonedParts(guess, zone)
    if (!shown) return wallUtcMs
    guess += wallUtcMs - Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute)
  }
  return guess
}
