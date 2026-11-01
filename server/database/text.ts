// PostgreSQL text/jsonb reject U+0000. Escape it losslessly at the storage boundary.
// The escape character escapes itself, so existing private-use characters also round-trip.
const escape = '\uE000'
const nullMarker = '\uE001'
export function encodeDatabaseText(value: string): string {
  if (!value.includes(escape) && !value.includes('\0')) return value
  return value.replaceAll(escape, escape + escape).replaceAll('\0', escape + nullMarker)
}
export function decodeDatabaseText(value: string): string {
  if (!value.includes(escape)) return value
  return value.replace(/\uE000([\uE000\uE001])/g, (_match, character: string) =>
    character === escape ? escape : '\0',
  )
}
export function mapDatabaseJson(value: unknown, transform: (value: string) => string): unknown {
  if (typeof value === 'string') return transform(value)
  if (Array.isArray(value)) return value.map(item => mapDatabaseJson(item, transform))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [transform(key), mapDatabaseJson(item, transform)]),
    )
  }
  return value
}
