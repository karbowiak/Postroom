import { z } from 'zod'
import { db } from './db'
import { accountContext } from './account-context'
import { groupwarePreferences } from './groupware-preferences'
import {
  classifyLocation,
  placeQuery,
  type EventPlaceResult,
  type GeocodedPlace,
} from '../../shared/event-location'
import pkg from '../../package.json'

/** OpenStreetMap Nominatim. Its usage policy: https://operations.osmfoundation.org/policies/nominatim/ */
export const nominatimUrl = 'https://nominatim.openstreetmap.org/search'
export const nominatimUserAgent = `Postroom/${pkg.version} (self-hosted calendar; event location maps)`
const requestTimeoutMs = 10_000

/**
 * One request per interval for the whole server process. Callers past `maxWaiting` are turned away
 * instead of queueing for minutes.
 */
export function createRateLimiter(
  intervalMs: number,
  maxWaiting: number,
  clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>(done => setTimeout(done, ms)) },
) {
  let nextSlot = 0
  let waiting = 0
  return async function slot() {
    if (waiting >= maxWaiting) return false
    const now = clock.now()
    const at = Math.max(now, nextSlot)
    nextSlot = at + intervalMs
    waiting++
    try {
      if (at > now) await clock.sleep(at - now)
    } finally {
      waiting--
    }
    return true
  }
}
const nominatimSlot = createRateLimiter(1000, 20)

const resultSchema = z.array(
  z.object({
    lat: z.coerce.number().min(-90).max(90),
    lon: z.coerce.number().min(-180).max(180),
    boundingbox: z.tuple([z.coerce.number(), z.coerce.number(), z.coerce.number(), z.coerce.number()]),
  }),
)

/** Ask Nominatim for one place. Only the location text leaves the server. Null means no match. */
async function nominatim(query: string): Promise<GeocodedPlace | null> {
  const url = `${nominatimUrl}?${new URLSearchParams({ q: query, format: 'jsonv2', limit: '1' })}`
  const response = await fetch(url, {
    headers: { 'User-Agent': nominatimUserAgent, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(requestTimeoutMs),
  })
  if (!response.ok) throw new Error(`Nominatim answered ${response.status}`)
  const [first] = resultSchema.parse(await response.json())
  return first ? { lat: first.lat, lon: first.lon, bbox: first.boundingbox } : null
}

type CachedRow = {
  found: boolean
  lat: number
  lon: number
  south: number
  north: number
  west: number
  east: number
}
function cachedResult(row: CachedRow): EventPlaceResult {
  return row.found
    ? {
        status: 'found',
        place: { lat: row.lat, lon: row.lon, bbox: [row.south, row.north, row.west, row.east] },
      }
    : { status: 'missing' }
}

async function lookUp(query: string): Promise<EventPlaceResult> {
  const row = await db()
    .prepare('SELECT found,lat,lon,south,north,west,east FROM event_places WHERE query=?')
    .get<CachedRow>(query)
  if (row) return cachedResult(row)
  if (!(await nominatimSlot())) return { status: 'unavailable' }
  let place: GeocodedPlace | null
  try {
    place = await nominatim(query)
  } catch {
    // A failed request is not an answer: it is not cached, and the next view tries again.
    return { status: 'unavailable' }
  }
  await db()
    .prepare(
      `INSERT INTO event_places(query,found,lat,lon,south,north,west,east,created_at)
       VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,query) DO NOTHING`,
    )
    .run(
      query,
      !!place,
      place?.lat ?? null,
      place?.lon ?? null,
      ...(place?.bbox ?? [null, null, null, null]),
      Date.now(),
    )
  return place ? { status: 'found', place } : { status: 'missing' }
}

/**
 * The address without the floor and door parts that geocoders do not know, such as Danish
 * "4. sal", "1 th", "2. tv" or "st. mf": "Street 12, 2. tv, 1234 Town" becomes "Street 12, 1234 Town".
 */
export function withoutFloor(query: string) {
  const floor = /^(?:\d{1,2}\.?\s*(?:sal|th|tv|mf)|st\.?(?:\s*(?:th|tv|mf))?|kld\.?)\.?$/i
  return query
    .split(',')
    .map(part =>
      part.trim().replace(/\s+(?:\d{1,2}\.?\s*(?:sal|th|tv|mf)|st\.?(?:\s*(?:th|tv|mf))?|kld\.?)\.?$/i, ''),
    )
    .filter(part => part && !floor.test(part))
    .join(', ')
}

/**
 * Simpler forms of an address to try in turn when the geocoder finds nothing: without the floor,
 * then without the house number, then without the first one or two words of a long street or
 * building name ("First Middle Name Arcade 1A, 1234 Town" ends at "Name Arcade, 1234 Town").
 * A form keeps at least two words of the name and the rest of the address.
 */
export function placeFallbacks(query: string) {
  const forms = [withoutFloor(query)]
  const [street = '', ...rest] = forms[0]!.split(', ')
  const words = street.replace(/\s+\d+[a-z]?$/i, '').split(/\s+/)
  if (rest.length) {
    for (let drop = 0; drop <= 2 && words.length - drop >= 2; drop++) {
      forms.push([words.slice(drop).join(' '), ...rest].join(', '))
    }
  }
  return [...new Set(forms)].filter(form => form !== query)
}

/** Reuse places for inbox maps without sending addresses from mail to the geocoder. */
export async function cachedEventPlaces(locations: string[]) {
  const queries = [
    ...new Set(locations.filter(location => classifyLocation(location) === 'place').map(placeQuery)),
  ]
  const matches = new Map<string, { query: string; place: GeocodedPlace }>()
  if (!queries.length || !(await groupwarePreferences()).showEventMaps) return matches
  const forms = [...new Set(queries.flatMap(query => [query, ...placeFallbacks(query)]))]
  const rows = await db()
    .prepare(
      `SELECT query,found,lat,lon,south,north,west,east FROM event_places
       WHERE query IN (${forms.map(() => '?').join(',')})`,
    )
    .all<CachedRow & { query: string }>(...forms)
  const byQuery = new Map(rows.map(row => [row.query, row]))
  for (const query of queries) {
    for (const form of [query, ...placeFallbacks(query)]) {
      const row = byQuery.get(form)
      if (!row) break
      const result = cachedResult(row)
      if (result.status !== 'found') continue
      matches.set(query, { query: form, place: result.place })
      break
    }
  }
  return matches
}

/** Concurrent views of one place share one lookup. */
const inFlight = new Map<string, Promise<EventPlaceResult>>()

/** The map position of an event location, from the cache or the geocoder. */
export async function eventPlace(location: string): Promise<EventPlaceResult> {
  if (classifyLocation(location) !== 'place') return { status: 'unsupported' }
  if (!(await groupwarePreferences()).showEventMaps) return { status: 'disabled' }
  const query = placeQuery(location)
  const key = `${accountContext().accountId}\n${query}`
  const pending = inFlight.get(key)
  if (pending) return await pending
  const work = lookUp(query)
    .then(async result => {
      // Floors, house numbers and long building names often make the geocoder miss.
      for (const form of result.status === 'missing' ? placeFallbacks(query) : []) {
        result = await lookUp(form)
        if (result.status !== 'missing') break
      }
      return result
    })
    .finally(() => inFlight.delete(key))
  inFlight.set(key, work)
  return await work
}
