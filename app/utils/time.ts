export const DISPLAY_ZONE = 'Europe/Copenhagen'
export const months = [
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
export const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

export const hasTimeZone = (value: string) => /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
const formatters = new Map<string, Intl.DateTimeFormat>()

export function zonedParts(value: string | number, zone = DISPLAY_ZONE) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  let formatter = formatters.get(zone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(zone, formatter)
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]))
  const { year, month, day, hour, minute } = parts as Record<
    'year' | 'month' | 'day' | 'hour' | 'minute',
    string
  >
  return {
    year,
    month,
    day,
    date: `${year}-${month}-${day}`,
    clock: `${hour}:${minute}`,
  }
}

export function shortMonth(month: string) {
  return months[Number(month) - 1]?.slice(0, 3)
}

/** "in 40 s", "2 min ago": short relative times for queue rows. */
export function relativeTime(at: number | null | undefined, now = Date.now()) {
  if (!at) return '—'
  const diff = at - now
  const abs = Math.abs(diff)
  const text =
    abs < 45_000
      ? `${Math.max(1, Math.round(abs / 1000))} s`
      : abs < 3_600_000
        ? `${Math.round(abs / 60_000)} min`
        : abs < 86_400_000
          ? `${Math.round(abs / 3_600_000)} h`
          : `${Math.round(abs / 86_400_000)} d`
  return diff > 0 ? `in ${text}` : `${text} ago`
}
