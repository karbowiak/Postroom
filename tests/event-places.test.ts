import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineEventHandler, getQuery } from 'h3'
import { createTestAccount } from './helpers/accounts'
import { requestEvent } from './helpers/http'
import { db } from '../server/lib/db'
import { validateInput } from '../server/utils/validation'
import { createRateLimiter, eventPlace, nominatimUrl, nominatimUserAgent } from '../server/lib/event-places'
import { groupwarePreferences, saveGroupwarePreferences } from '../server/lib/groupware-preferences'
import {
  classifyLocation,
  locationMapLinks,
  normalizeLocation,
  osmEmbedUrl,
  placeQuery,
} from '../shared/event-location'

vi.stubGlobal('defineEventHandler', defineEventHandler)
vi.stubGlobal('getQuery', getQuery)
vi.stubGlobal('validateInput', validateInput)
const fetchStub = vi.fn<typeof fetch>()
vi.stubGlobal('fetch', fetchStub)
afterAll(() => vi.unstubAllGlobals())

const mail = { host: 'mail.example.test', port: 993, user: 'places@example.test', password: 'fixture' }
const alice = await createTestAccount(mail)
const bob = await createTestAccount({ ...mail, user: 'other-places@example.test' })
const match = [{ lat: '55.6761', lon: '12.5683', boundingbox: ['55.6760', '55.6762', '12.5682', '12.5684'] }]
const reply = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
  )
const settings = async (showEventMaps: boolean) =>
  await saveGroupwarePreferences({
    defaultCalendarId: null,
    defaultAddressBookId: null,
    syncIntervalMinutes: 5,
    showEventMaps,
  })
beforeEach(async () => {
  fetchStub.mockReset().mockImplementation(() => reply(match))
  for (const account of [alice, bob]) {
    await account.run(async () => {
      await db().exec("DELETE FROM event_places; DELETE FROM app_settings WHERE key='groupware.preferences'")
    })
  }
})

describe('Event location classifier', () => {
  it.each([
    ['Rådhuspladsen 1, 1550 København', 'place'],
    ['Conference room B, 221B Baker Street, London', 'place'],
    ['  Café   Central\n Wien ', 'place'],
    ['https://example.test/room', 'link'],
    ['www.example.test', 'link'],
    ['zoom.us/j/123456789', 'link'],
    ['Office, then https://meet.example.test/abc', 'link'],
    ['Microsoft Teams Meeting', 'online'],
    ['Zoom', 'online'],
    ['Google Meet', 'online'],
    ['Webex call', 'online'],
    ['', 'none'],
    ['   ', 'none'],
    ['+45 12 34 56 78', 'none'],
    ['Room 4', 'none'],
    ['Meeting room B2', 'none'],
    ['Office', 'none'],
    ['x'.repeat(201), 'none'],
  ])('treats %j as %s', (text, kind) => expect(classifyLocation(text)).toBe(kind))

  it('normalizes text for the cache key', () =>
    expect(normalizeLocation('  Café   CENTRAL\n Wien ')).toBe('café central wien'))

  it('leaves room labels out of the geocoder query', () => {
    expect(placeQuery('Room 4, Rådhuspladsen 1,  København')).toBe('rådhuspladsen 1, københavn')
    expect(placeQuery('Meeting room B2, Floor 3, Main St 1')).toBe('main st 1')
    expect(classifyLocation('Room 4, Floor 2')).toBe('none')
  })

  it('links to three map services with the location text only', () => {
    const links = locationMapLinks('Main St 1 & 2')
    expect(links.map(link => link.label)).toEqual([
      'Open in OpenStreetMap',
      'Open in Google Maps',
      'Open in Apple Maps',
    ])
    for (const link of links) expect(link.href).toContain('Main%20St%201%20%26%202')
  })

  it('pads a tiny bounding box around the marker', () => {
    const url = new URL(
      osmEmbedUrl({ lat: 55.6761, lon: 12.5683, bbox: [55.676, 55.6762, 12.5682, 12.5684] }),
    )
    expect(url.origin + url.pathname).toBe('https://www.openstreetmap.org/export/embed.html')
    const [west, south, east, north] = url.searchParams.get('bbox')!.split(',').map(Number) as number[]
    expect(east! - west!).toBeCloseTo(0.006, 5)
    expect(north! - south!).toBeCloseTo(0.006, 5)
    expect(url.searchParams.get('marker')).toBe('55.67610,12.56830')
  })
})

describe('Rate limiter', () => {
  it('spaces slots by the interval and turns away callers past the waiting limit', async () => {
    let now = 1000
    const waits: number[] = []
    const slot = createRateLimiter(1000, 2, {
      now: () => now,
      sleep: async ms => {
        waits.push(ms)
        await new Promise(done => setTimeout(done, 5))
      },
    })
    const results = await Promise.all([slot(), slot(), slot(), slot()])
    expect(results).toEqual([true, true, true, false])
    expect(waits).toEqual([1000, 2000])
    now = 10_000
    expect(await slot()).toBe(true)
    expect(waits).toHaveLength(2)
  })

  it('makes one Nominatim request per second across lookups', async () =>
    await alice.run(async () => {
      const times: number[] = []
      fetchStub.mockImplementation(() => {
        times.push(Date.now())
        return reply(match)
      })
      await Promise.all([eventPlace('Nørrebrogade 1, København'), eventPlace('Vesterbrogade 1, København')])
      expect(times).toHaveLength(2)
      expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(990)
    }))
})

describe('Event places', () => {
  it('geocodes a place once and answers again from the cache', async () =>
    await alice.run(async () => {
      expect(await eventPlace('Rådhuspladsen 1, København')).toEqual({
        status: 'found',
        place: { lat: 55.6761, lon: 12.5683, bbox: [55.676, 55.6762, 12.5682, 12.5684] },
      })
      expect(await eventPlace('  rådhuspladsen 1,   KØBENHAVN ')).toMatchObject({ status: 'found' })
      expect(fetchStub).toHaveBeenCalledTimes(1)
      const [url, init] = fetchStub.mock.calls[0]!
      const request = new URL(String(url))
      expect(request.origin + request.pathname).toBe(nominatimUrl)
      expect(Object.fromEntries(request.searchParams)).toEqual({
        q: 'rådhuspladsen 1, københavn',
        format: 'jsonv2',
        limit: '1',
      })
      expect(init?.headers).toEqual({ 'User-Agent': nominatimUserAgent, Accept: 'application/json' })
    }))

  it('looks up a place without its room label', async () =>
    await alice.run(async () => {
      await eventPlace('Room 4, Rådhuspladsen 1, København')
      await eventPlace('Rådhuspladsen 1, København')
      expect(fetchStub).toHaveBeenCalledTimes(1)
      expect(new URL(String(fetchStub.mock.calls[0]![0])).searchParams.get('q')).toBe(
        'rådhuspladsen 1, københavn',
      )
    }))

  it('caches a place that has no match', async () =>
    await alice.run(async () => {
      fetchStub.mockImplementation(() => reply([]))
      expect(await eventPlace('Nowhere street 999')).toEqual({ status: 'missing' })
      expect(await eventPlace('Nowhere street 999')).toEqual({ status: 'missing' })
      expect(fetchStub).toHaveBeenCalledTimes(1)
    }))

  it('does not cache a failed request', async () =>
    await alice.run(async () => {
      fetchStub.mockImplementationOnce(() => reply({ error: 'busy' }, 503))
      expect(await eventPlace('Strøget 2, København')).toEqual({ status: 'unavailable' })
      expect(await eventPlace('Strøget 2, København')).toMatchObject({ status: 'found' })
      expect(fetchStub).toHaveBeenCalledTimes(2)
    }))

  it('shares one lookup between concurrent views', async () =>
    await alice.run(async () => {
      const results = await Promise.all([eventPlace('Torvet 3, Aarhus'), eventPlace('torvet 3, aarhus')])
      expect(results.map(result => result.status)).toEqual(['found', 'found'])
      expect(fetchStub).toHaveBeenCalledTimes(1)
    }))

  it('never geocodes meeting links or URLs', async () =>
    await alice.run(async () => {
      expect(await eventPlace('Microsoft Teams Meeting')).toEqual({ status: 'unsupported' })
      expect(await eventPlace('https://zoom.us/j/123')).toEqual({ status: 'unsupported' })
      expect(fetchStub).not.toHaveBeenCalled()
    }))

  it('keeps each cache to its own user', async () => {
    await alice.run(async () => await eventPlace('Kongens Nytorv 1, København'))
    await bob.run(async () => {
      expect(await db().prepare('SELECT count(*)::int AS n FROM event_places').get()).toEqual({ n: 0 })
      await eventPlace('Kongens Nytorv 1, København')
    })
    expect(fetchStub).toHaveBeenCalledTimes(2)
  })
})

describe('Map setting', () => {
  it('is on by default and stored with the groupware preferences', async () =>
    await alice.run(async () => {
      expect((await groupwarePreferences()).showEventMaps).toBe(true)
      await settings(false)
      expect((await groupwarePreferences()).showEventMaps).toBe(false)
      expect((await bob.run(groupwarePreferences)).showEventMaps).toBe(true)
    }))

  it('sends nothing to OpenStreetMap when off, even for a cached place', async () =>
    await alice.run(async () => {
      await eventPlace('Amagertorv 1, København')
      await settings(false)
      expect(await eventPlace('Amagertorv 1, København')).toEqual({ status: 'disabled' })
      expect(await eventPlace('Gammeltorv 1, København')).toEqual({ status: 'disabled' })
      expect(fetchStub).toHaveBeenCalledTimes(1)
    }))
})

const handler = (await import('../server/api/calendar/place.get')).default
describe('Place API', () => {
  const call = (query: string) =>
    alice.run(
      async () => await handler(requestEvent(new Request(`http://fixture.test/api/calendar/place?${query}`))),
    )

  it('returns the place of a location', async () => {
    expect(await call('location=' + encodeURIComponent('Rådhuspladsen 1, København'))).toMatchObject({
      status: 'found',
      place: { lat: 55.6761, lon: 12.5683 },
    })
  })

  it('rejects a missing or oversized location', async () => {
    await expect(call('')).rejects.toMatchObject({ statusCode: 400 })
    await expect(call('location=' + 'x'.repeat(1001))).rejects.toMatchObject({ statusCode: 400 })
    expect(fetchStub).not.toHaveBeenCalled()
  })
})

describe('withoutFloor', () => {
  it('drops floor and door parts that geocoders miss', async () => {
    const { withoutFloor } = await import('../server/lib/event-places')
    expect(withoutFloor('Exampleway 44 1th, 1234 Town, Denmark')).toBe('Exampleway 44, 1234 Town, Denmark')
    expect(withoutFloor('Example Arkaden 1K,4. Sal, 1234 Town')).toBe('Example Arkaden 1K, 1234 Town')
    expect(withoutFloor('Street 12, 2. tv, 1234 Town')).toBe('Street 12, 1234 Town')
    expect(withoutFloor('Road 3 st. mf, 1234 Town')).toBe('Road 3, 1234 Town')
    expect(withoutFloor('Plain Street 5, 1234 Town')).toBe('Plain Street 5, 1234 Town')
  })
})

describe('placeFallbacks', () => {
  it('simplifies an address step by step and keeps two words of the name', async () => {
    const { placeFallbacks } = await import('../server/lib/event-places')
    expect(placeFallbacks('First Middle Name Arcade 1A,4. Sal, 1234 Town')).toEqual([
      'First Middle Name Arcade 1A, 1234 Town',
      'First Middle Name Arcade, 1234 Town',
      'Middle Name Arcade, 1234 Town',
      'Name Arcade, 1234 Town',
    ])
    expect(placeFallbacks('Short 5, 1234 Town')).toEqual([])
  })
})
