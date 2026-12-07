/** How Postroom treats the location text of a calendar event. Only a `place` is ever geocoded. */
export type EventLocationKind = 'place' | 'online' | 'link' | 'none'

/** Longer text is a note, not an address. */
export const maxPlaceLength = 200

const urlPattern = /\b(?:https?|ftp|sip|tel|mailto):|\bwww\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S/i
const meetingPattern =
  /\b(?:zoom|teams|google meet|meet\.google|hangouts?|webex|whereby|jitsi|gotomeeting|goto meeting|skype|bluejeans|chime|facetime|discord|slack huddle|ringcentral|dial[- ]?in|conference call|video call|phone call|online|virtual|remote)\b/i
/** A room label on its own, such as "Room 4" or "Meeting room B2", names no place on a map. */
const roomPattern =
  /^(?:(?:meeting|conference|board) ?room|room|rm\.?|office|floor|desk|hall|lab)\s*[\w.-]{0,6}$/i

/** Whitespace-collapsed, case-folded text: the cache key and the text sent to the geocoder. */
export function normalizeLocation(text: string) {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * The text sent to the geocoder and used as the cache key: the normalized location without parts
 * that only name a room, so "Room 4, Main St 1, Town" looks up "main st 1, town".
 */
export function placeQuery(text: string) {
  const parts = normalizeLocation(text).split(',')
  const place = parts.map(part => part.trim()).filter(part => part && !roomPattern.test(part))
  return place.join(', ')
}

export function classifyLocation(text: string | null | undefined): EventLocationKind {
  const value = normalizeLocation(text || '')
  if (!value || value.length > maxPlaceLength || !/\p{L}/u.test(value)) return 'none'
  if (urlPattern.test(value)) return 'link'
  if (meetingPattern.test(value)) return 'online'
  return placeQuery(value) ? 'place' : 'none'
}

/** Links that search the location text in each map service. They need no geocoding. */
export function locationMapLinks(text: string) {
  const query = encodeURIComponent(text.replace(/\s+/g, ' ').trim())
  return [
    {
      label: 'Open in OpenStreetMap',
      name: 'OpenStreetMap',
      icon: 'i-simple-icons-openstreetmap',
      href: `https://www.openstreetmap.org/search?query=${query}`,
    },
    {
      label: 'Open in Google Maps',
      name: 'Google',
      icon: 'i-simple-icons-googlemaps',
      href: `https://www.google.com/maps/search/?api=1&query=${query}`,
    },
    {
      label: 'Open in Apple Maps',
      name: 'Apple',
      icon: 'i-simple-icons-apple',
      href: `https://maps.apple.com/?q=${query}`,
    },
  ]
}

export type GeocodedPlace = {
  lat: number
  lon: number
  /** South, north, west, east, in degrees. */
  bbox: [number, number, number, number]
}
export type EventPlaceResult =
  | { status: 'found'; place: GeocodedPlace }
  | { status: 'missing' | 'disabled' | 'unsupported' | 'unavailable' }

/** The smallest map span, in degrees, so a single building still shows its street. */
const minimumSpan = 0.006

/** An embedded OpenStreetMap view of the place, with a marker. */
export function osmEmbedUrl(place: GeocodedPlace) {
  const [south, north, west, east] = place.bbox
  const pad = (low: number, high: number, center: number) => {
    const half = Math.max(high - low, minimumSpan) / 2
    return [Math.min(low, center - half), Math.max(high, center + half)] as const
  }
  const [s, n] = pad(south, north, place.lat)
  const [w, e] = pad(west, east, place.lon)
  const bbox = [w, s, e, n].map(value => value.toFixed(5)).join(',')
  return `https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${place.lat.toFixed(5)},${place.lon.toFixed(5)}`
}
