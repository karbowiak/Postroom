// Event places, ported from the reference (shared/event-location.ts): which location text names a
// place, what the geocoder gets, OpenStreetMap's embed and links to map services. Calendar events and
// contacts' addresses both use it.

/** How Postroom treats the location text of a calendar event. Only a `place` is ever geocoded. */
export type EventLocationKind = 'place' | 'online' | 'link' | 'none'

/** Longer text is a note, not an address. */
export const maxPlaceLength = 200

const urlPattern = /\b(?:https?|ftp|sip|tel|mailto):|\bwww\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S/i
const meetingPattern =
  /\b(?:zoom|teams|google meet|meet\.google|hangouts?|webex|whereby|jitsi|gotomeeting|goto meeting|skype|bluejeans|chime|facetime|discord|slack huddle|ringcentral|dial[- ]?in|conference call|video call|phone call|online|virtual|remote)\b/i
/** A room label on its own, such as "Room 4" or "Meeting room B2", names no place on a map. */
const roomPattern = /^(?:(?:meeting|conference|board) ?room|room|rm\.?|office|floor|desk|hall|lab)\s*[\w.-]{0,6}$/i

/** Whitespace-collapsed, case-folded text: the cache key and the text sent to the geocoder. */
export function normalizeLocation(text: string) {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** The geocoder's text: the normalized location without parts that only name a room. */
export function placeQuery(text: string) {
  return normalizeLocation(text).split(',').map(part => part.trim()).filter(part => part && !roomPattern.test(part)).join(', ')
}

/** The narrowest span the embedded map shows, in degrees, so a single building is not zoomed in too far. */
const minimumSpan = 0.006

/** OpenStreetMap's embeddable map of a found place: its bounding box (at least `minimumSpan`) and a marker. */
export function osmEmbedUrl(place: { lat: number; lon: number; bbox: number[] }) {
  const [south = place.lat, north = place.lat, west = place.lon, east = place.lon] = place.bbox
  const pad = (low: number, high: number, center: number) => {
    const half = Math.max(high - low, minimumSpan) / 2
    return [Math.min(low, center - half), Math.max(high, center + half)] as const
  }
  const [s, n] = pad(south, north, place.lat)
  const [w, e] = pad(west, east, place.lon)
  const bbox = [w, s, e, n].map(value => value.toFixed(5)).join(',')
  return `https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${place.lat.toFixed(5)},${place.lon.toFixed(5)}`
}

export function classifyLocation(text: string | null | undefined): EventLocationKind {
  const value = normalizeLocation(text || '')
  if (!value || value.length > maxPlaceLength || !/\p{L}/u.test(value)) return 'none'
  if (urlPattern.test(value)) return 'link'
  if (meetingPattern.test(value)) return 'online'
  return placeQuery(value) ? 'place' : 'none'
}

/** Links that search the location text in each map service. They need no geocoding. */
export const osmSearchUrl = (query: string) => `https://www.openstreetmap.org/search?query=${encodeURIComponent(query)}`

export function locationMapLinks(text: string) {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  const query = encodeURIComponent(trimmed)
  return [
    { label: 'Open in OpenStreetMap', name: 'OpenStreetMap', href: osmSearchUrl(trimmed) },
    { label: 'Open in Google Maps', name: 'Google', href: `https://www.google.com/maps/search/?api=1&query=${query}` },
    { label: 'Open in Apple Maps', name: 'Apple', href: `https://maps.apple.com/?q=${query}` },
  ]
}
