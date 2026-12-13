// People: initials and stable hue hashes for avatars and the contacts view, after the reference's
// app/utils/people.ts. Mail, contacts and recipients share them, so a person looks the same everywhere.

/** Up to two initials, ignoring an address part and quotes: "Ada Lovelace" → "AL", "desk@gallery.example" → "DG". */
export function initials(value: string) {
  return value.replace(/<.*>/g, '').replaceAll('"', '').split(/[\s@]+/).filter(Boolean).slice(0, 2)
    .map(part => part[0]).join('').toUpperCase() || '?'
}

/** A stable unsigned hash of a person's name or address, case-insensitive. */
export function personHash(value: string) {
  let hash = 0
  for (const char of value.toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return hash
}

/** The reference's hue hash (0–359), for the contact hero gradient and tinted icons. */
export function personHueDegrees(value: string) {
  let hash = 0
  for (const char of value.toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) % 360
  return hash
}
