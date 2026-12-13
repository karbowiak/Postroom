// Shared formatting: dates and times in the display zone (data/time.ts), relative times, file sizes,
// counts and plurals. Every view formats through these, so one change reaches them all.
import { partsClock, zonedParts } from './time'

export const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
/** "Jan" to "Dec". */
export const shortMonths = months.map(month => month.slice(0, 3))

/** Unix seconds or milliseconds as milliseconds (the contract mixes both). */
export function toMillis(value: number | null | undefined) {
  if (value == null) return null
  return value < 1e12 ? value * 1000 : value
}

/** The display zone's parts of a time in seconds or milliseconds. */
const partsOf = (value: number | null | undefined) => {
  const at = toMillis(value)
  return at === null ? null : zonedParts(at)
}
const clockOf = partsClock

/** "7 Dec 2026, 09:12" in the display zone, the reference's formatFullDateTime. */
export function dateTime(value: number | null | undefined) {
  const p = partsOf(value)
  return p ? `${p.day} ${shortMonths[p.month - 1]} ${p.year}, ${clockOf(p)}` : ''
}

/** "6 Dec, 09:12" in the display zone, the reference's formatDateTime. */
export function dayTime(value: number | null | undefined) {
  const p = partsOf(value)
  return p ? `${p.day} ${shortMonths[p.month - 1]}, ${clockOf(p)}` : ''
}

/** "7 Dec 2026" in the display zone. */
export function dateOnly(value: number | null | undefined) {
  const p = partsOf(value)
  return p ? `${p.day} ${shortMonths[p.month - 1]} ${p.year}` : ''
}

/** "14:19" for a time today, "31 Oct 14:19" otherwise, in the display zone. */
export function shortTime(value: number | null | undefined, now: number) {
  const p = partsOf(value)
  const today = zonedParts(now)
  if (!p || !today) return ''
  return p.serial === today.serial ? clockOf(p) : `${p.day} ${shortMonths[p.month - 1]} ${clockOf(p)}`
}

const units = [
  { limit: 3600, size: 60, label: () => 'min' },
  { limit: 86_400, size: 3600, label: (n: number) => n === 1 ? 'hour' : 'hours' },
  { limit: 2_592_000, size: 86_400, label: (n: number) => n === 1 ? 'day' : 'days' },
  { limit: 31_536_000, size: 2_592_000, label: (n: number) => n === 1 ? 'month' : 'months' },
  { limit: Infinity, size: 31_536_000, label: (n: number) => n === 1 ? 'year' : 'years' },
] as const

/**
 * A time relative to `now`: "5 min ago", "in 3 days", "in 40 s". A past time under 45 s is
 * "just now"; no time is `none` ("never").
 */
export function relativeTime(value: number | null | undefined, now: number, none = 'never') {
  const at = toMillis(value)
  if (at === null || !at) return none
  const seconds = Math.round((at - now) / 1000)
  const abs = Math.abs(seconds)
  let text: string
  if (abs < 45) {
    if (seconds <= 0) return 'just now'
    text = `${Math.max(1, abs)} s`
  } else {
    const unit = units.find(u => abs < u.limit)!
    const count = Math.max(1, Math.round(abs / unit.size))
    text = `${count} ${unit.label(count)}`
  }
  return seconds < 0 ? `${text} ago` : `in ${text}`
}

/** How long from `since` to `now`, in its two largest units: "40 s", "12 min", "3 hours 20 min", "2 days 4 hours". */
export function duration(since: number | null | undefined, now: number) {
  const at = toMillis(since)
  if (at === null) return ''
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  if (days) return plural(days, 'day') + (hours ? ' ' + plural(hours, 'hour') : '')
  if (hours) return plural(hours, 'hour') + (minutes ? ` ${minutes} min` : '')
  return minutes ? `${minutes} min` : `${seconds} s`
}

/** Bytes as "482 KB" or "12.4 MB": whole bytes and kilobytes, one decimal from megabytes under 10. */
export function fileSize(bytes: number | null | undefined) {
  if (!bytes || bytes <= 0) return '0 B'
  const steps = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(steps.length - 1, Math.max(0, Math.floor(Math.log(bytes) / Math.log(1024))))
  const value = bytes / 1024 ** i
  return `${value >= 10 || i < 2 ? Math.round(value) : value.toFixed(1)} ${steps[i]}`
}

/** "12,480": a count with thousands separators. */
export const formatCount = (value: number | null | undefined) => (value || 0).toLocaleString('en-GB')

/** "1 message", "3 messages", "12,480 messages"; `many` defaults to `one` + "s". */
export const plural = (count: number, one: string, many = one + 's') => `${formatCount(count)} ${count === 1 ? one : many}`
