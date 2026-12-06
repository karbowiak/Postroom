import { hasTimeZone, shortMonth, zonedParts } from './time'

function parts(value: string | number) {
  // Floating calendar times have no offset; preserve their wall-clock values.
  if (typeof value !== 'string' || hasTimeZone(value)) return zonedParts(value)
  return zonedParts(value.includes('T') ? `${value}Z` : value, 'UTC')
}
// Compose punctuation explicitly: ICU/CLDR versions differ between Bun and browsers.
export function formatFullDateTime(value: string) {
  const p = parts(value)
  return p ? `${Number(p.day)} ${shortMonth(p.month)} ${p.year}, ${p.clock}` : 'Unknown date'
}
export function formatDateTime(value: string | number) {
  const p = parts(value)
  return p ? `${Number(p.day)} ${shortMonth(p.month)}, ${p.clock}` : 'Unknown date'
}
