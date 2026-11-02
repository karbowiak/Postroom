const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const options: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
}
const local = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'Europe/Copenhagen' })
const floating = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' })

function parts(value: string) {
  // Floating calendar times have no offset; preserve their wall-clock values.
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
  const date = new Date(!hasZone && value.includes('T') ? `${value}Z` : value)
  if (!Number.isFinite(date.getTime())) return null
  const result = Object.fromEntries(
    (hasZone ? local : floating).formatToParts(date).map(part => [part.type, part.value]),
  )
  return {
    year: result.year,
    hour: result.hour,
    minute: result.minute,
    day: String(Number(result.day)),
    month: months[Number(result.month) - 1],
  }
}
// Compose punctuation explicitly: ICU/CLDR versions differ between Bun and browsers.
export function formatDate(value: string) {
  const p = parts(value)
  return p ? `${p.day} ${p.month} ${p.year}` : 'Unknown date'
}
export function formatFullDateTime(value: string) {
  const p = parts(value)
  return p ? `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute}` : 'Unknown date'
}
export function formatDateTime(value: string) {
  const p = parts(value)
  return p ? `${p.day} ${p.month}, ${p.hour}:${p.minute}` : 'Unknown date'
}
