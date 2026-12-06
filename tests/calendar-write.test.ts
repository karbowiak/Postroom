import { createTestGroupwareAccount } from './helpers/accounts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../server/lib/db'
import { clearDavCache } from '../server/lib/dav'
import { eventsSince } from '../server/lib/events'
import {
  buildEventIcs,
  createEvent,
  deleteEvent,
  eventCreateSchema,
  eventPatchSchema,
  excludeOccurrenceIcs,
  patchEventIcs,
  updateEvent,
} from '../server/lib/calendar-write'
import { davCreate } from '../server/lib/dav-write'
const client = vi.hoisted(() => ({
  createObject: vi.fn(),
  updateObject: vi.fn(),
  deleteObject: vi.fn(),
  fetchCalendarObjects: vi.fn(),
  fetchVCards: vi.fn(),
}))
vi.mock('../server/lib/dav', async importOriginal => ({
  ...(await importOriginal<typeof import('../server/lib/dav')>()),
  davClient: async () => client,
}))
const reply = (status: number, etag?: string) =>
  new Response(null, { status, headers: etag ? { ETag: etag } : {} })
const lines = (...rows: string[]) => rows.join('\r\n')
const recurring = lines(
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Other//EN',
  'BEGIN:VEVENT',
  'UID:series-1',
  'DTSTART:20261001T100000Z',
  'DTEND:20261001T110000Z',
  'RRULE:FREQ=DAILY;COUNT=5',
  'SUMMARY:Standup',
  'SEQUENCE:3',
  'ATTENDEE;CN=Ada:mailto:ada@example.test',
  'X-CUSTOM:keep-me',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'TRIGGER:-PT15M',
  'DESCRIPTION:Soon',
  'END:VALARM',
  'END:VEVENT',
  'END:VCALENDAR',
)
let calendarId = 0
const davService = await createTestGroupwareAccount()
beforeEach(async () => {
  await db().prepare('DELETE FROM dav_collections').run()
  await db().prepare('DELETE FROM live_events').run()
  clearDavCache()
  for (const fn of Object.values(client)) fn.mockReset()
  calendarId = Number(
    (
      await db()
        .prepare('INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,?,?,?)')
        .run(davService.id, 'calendar', 'https://cloud.test/dav/cal/', 'Work')
    ).lastInsertRowid,
  )
})
async function seed(data: string, etag = '"v1"') {
  return Number(
    (
      await db()
        .prepare('INSERT INTO dav_objects(collection_id,url,etag,data,synced_at) VALUES(?,?,?,?,?)')
        .run(calendarId, 'https://cloud.test/dav/cal/series-1.ics', etag, data, '2026-01-01T00:00:00Z')
    ).lastInsertRowid,
  )
}
const row = async (id: number) =>
  (await db().prepare('SELECT * FROM dav_objects WHERE id=?').get(id)) as
    | {
        data: string
        etag: string
      }
    | undefined
describe('ICS generation', () => {
  it('writes all-day events with VALUE=DATE and an exclusive end', () => {
    const ics = buildEventIcs(
      { summary: 'Holiday', allDay: true, start: '2026-10-01', end: '2026-10-03', location: 'Beach' },
      'u1@postroom',
    )
    expect(ics).toContain('PRODID:-//Postroom//EN')
    expect(ics).toContain('VERSION:2.0')
    expect(ics).toContain('UID:u1@postroom')
    expect(ics).toContain('DTSTART;VALUE=DATE:20261001')
    expect(ics).toContain('DTEND;VALUE=DATE:20261003')
    expect(ics).toContain('LOCATION:Beach')
    for (const name of ['DTSTAMP', 'CREATED', 'LAST-MODIFIED']) expect(ics).toContain(`${name}:`)
  })
  it('writes timed events in UTC', () => {
    const ics = buildEventIcs(
      { summary: 'Call', allDay: false, start: '2026-10-01T12:00:00+02:00', end: '2026-10-01T13:30:00Z' },
      'u2@postroom',
    )
    expect(ics).toContain('DTSTART:20261001T100000Z')
    expect(ics).toContain('DTEND:20261001T133000Z')
  })
  it('rejects bad ranges and dates', () => {
    const base = { summary: 'x', allDay: false }
    expect(() =>
      buildEventIcs({ ...base, start: '2026-10-01T10:00:00Z', end: '2026-10-01T10:00:00Z' }),
    ).toThrow(/after the start/)
    expect(() => buildEventIcs({ ...base, allDay: true, start: '2026-10-02', end: '2026-10-02' })).toThrow(
      /after the start/,
    )
    expect(() => buildEventIcs({ ...base, allDay: true, start: '2026-02-30', end: '2026-03-02' })).toThrow(
      /YYYY-MM-DD/,
    )
    expect(() => buildEventIcs({ ...base, start: '2026-10-01', end: '2026-10-02' })).toThrow(/ISO 8601/)
    expect(
      eventCreateSchema.safeParse({ calendarId: 1, summary: '', allDay: false, start: 'a', end: 'b' })
        .success,
    ).toBe(false)
    expect(eventPatchSchema.safeParse({}).success).toBe(false)
  })
})
describe('PATCH', () => {
  it('changes only the given fields, preserving everything else and bumping SEQUENCE', () => {
    const next = patchEventIcs(recurring, { summary: 'Daily sync', location: 'Room 4' })
    expect(next).toContain('SUMMARY:Daily sync')
    expect(next).toContain('LOCATION:Room 4')
    expect(next).toContain('RRULE:FREQ=DAILY;COUNT=5')
    expect(next).toContain('ATTENDEE;CN=Ada:mailto:ada@example.test')
    expect(next).toContain('X-CUSTOM:keep-me')
    expect(next).toContain('BEGIN:VALARM')
    expect(next).toContain('DTSTART:20261001T100000Z')
    expect(next).toContain('SEQUENCE:4')
    expect(next).toContain('LAST-MODIFIED:')
  })
  it('switches between timed and all-day', () => {
    const allDay = patchEventIcs(recurring, { allDay: true, start: '2026-10-01', end: '2026-10-02' })
    expect(allDay).toContain('DTSTART;VALUE=DATE:20261001')
    expect(allDay).toContain('DTEND;VALUE=DATE:20261002')
    expect(allDay).not.toContain('DTEND:20261001T110000Z')
    const timed = patchEventIcs(allDay, {
      allDay: false,
      start: '2026-10-01T08:00:00Z',
      end: '2026-10-01T09:00:00Z',
    })
    expect(timed).toContain('DTSTART:20261001T080000Z')
    expect(timed).toContain('DTEND:20261001T090000Z')
  })
  it('keeps the duration when only the start moves and rejects an inverted end', () => {
    expect(patchEventIcs(recurring, { start: '2026-10-01T12:00:00Z' })).toContain('DTEND:20261001T130000Z')
    expect(() => patchEventIcs(recurring, { end: '2026-10-01T09:00:00Z' })).toThrow(/after the start/)
  })
  it('updates the server and the local cache, returning a calendarEvents-shaped event', async () => {
    const id = await seed(recurring)
    client.updateObject.mockResolvedValue(reply(204, '"v2"'))
    const event = await updateEvent(id, { summary: 'Renamed' })
    expect(client.updateObject).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://cloud.test/dav/cal/series-1.ics', etag: '"v1"' }),
    )
    expect(await row(id)).toMatchObject({ etag: '"v2"' })
    expect((await row(id))!.data).toContain('SUMMARY:Renamed')
    expect(event).toMatchObject({
      objectId: id,
      calendarId,
      recurring: true,
      summary: 'Renamed',
      start: '2026-10-01T10:00:00.000Z',
      allDay: false,
    })
    expect((await eventsSince(0)).some(e => e.topic === 'sync' && e.payload.state === 'success')).toBe(true)
  })
  it('maps 412 to 409 and leaves the cache alone', async () => {
    const id = await seed(recurring)
    client.updateObject.mockResolvedValue(reply(412))
    await expect(updateEvent(id, { summary: 'Nope' })).rejects.toMatchObject({
      statusCode: 409,
      message: 'This event changed on the server. Reload and try again.',
    })
    expect(await row(id)).toMatchObject({ etag: '"v1"' })
  })
  it('refuses to move a later server version when the patch response omitted its ETag', async () => {
    const id = await seed(recurring)
    client.updateObject.mockResolvedValue(reply(204))
    client.fetchCalendarObjects.mockResolvedValue([
      { url: 'https://cloud.test/dav/cal/series-1.ics', etag: '"later"', data: recurring },
    ])
    await expect(
      updateEvent(id, { summary: 'Reviewed patch', calendarId: calendarId + 100 }),
    ).rejects.toMatchObject({ statusCode: 409 })
    expect((await row(id))!.etag).toBeNull()
  })
  it('fetches the etag when the server does not return one', async () => {
    const id = await seed(recurring)
    client.updateObject.mockResolvedValue(reply(204))
    client.fetchCalendarObjects.mockImplementation(async () => {
      const [{ url, data }] = client.updateObject.mock.calls[0]!
      return [{ url, data, etag: '"fetched"' }]
    })
    await updateEvent(id, { summary: 'Again' })
    expect((await row(id))!.etag).toBe('"fetched"')
  })
})
describe('create and delete', () => {
  it('creates with If-None-Match and caches the new row', async () => {
    client.createObject.mockResolvedValue(reply(201, '"n1"'))
    const event = await createEvent({
      calendarId,
      summary: 'Lunch',
      allDay: false,
      start: '2026-10-05T11:00:00Z',
      end: '2026-10-05T12:00:00Z',
    })
    const call = client.createObject.mock.calls[0]![0]
    expect(call.url).toMatch(/^https:\/\/cloud\.test\/dav\/cal\/[0-9a-f-]+@postroom\.ics$/)
    expect(call.headers).toMatchObject({
      'If-None-Match': '*',
      'Content-Type': expect.stringContaining('text/calendar'),
    })
    expect(event).toBeDefined()
    expect(await row(event!.objectId)).toMatchObject({ etag: '"n1"' })
    expect(event).toMatchObject({ calendarId, recurring: false, summary: 'Lunch' })
  })
  it('rejects an unknown calendar and uses vCard content type for contacts', async () => {
    await expect(
      createEvent({ calendarId: 9999, summary: 'x', allDay: true, start: '2026-10-01', end: '2026-10-02' }),
    ).rejects.toMatchObject({ statusCode: 404 })
    const book = Number(
      (
        await db()
          .prepare('INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,?,?,?)')
          .run(davService.id, 'contacts', 'https://cloud.test/dav/book/', 'Book')
      ).lastInsertRowid,
    )
    client.createObject.mockResolvedValue(reply(201, '"c1"'))
    const id = await davCreate('contacts', book, 'a.vcf', 'BEGIN:VCARD\r\nEND:VCARD')
    expect(client.createObject.mock.calls[0]![0].headers['Content-Type']).toContain('text/vcard')
    expect(await row(id)).toMatchObject({ etag: '"c1"' })
  })
  it('deletes the object remotely and locally', async () => {
    const id = await seed(recurring)
    client.deleteObject.mockResolvedValue(reply(204))
    await expect(deleteEvent(id)).resolves.toEqual({ ok: true })
    expect(client.deleteObject).toHaveBeenCalledWith(expect.objectContaining({ etag: '"v1"' }))
    expect(await row(id)).toBeFalsy()
  })
  it('excludes a single occurrence with EXDATE instead of deleting', async () => {
    const id = await seed(recurring)
    client.updateObject.mockResolvedValue(reply(204, '"v2"'))
    await deleteEvent(id, '2026-10-03T10:00:00.000Z')
    expect(client.deleteObject).not.toHaveBeenCalled()
    expect((await row(id))!.data).toContain('EXDATE:20261003T100000Z')
    expect((await row(id))!.data).toContain('RRULE:FREQ=DAILY;COUNT=5')
  })
  it('matches the DTSTART type for EXDATE (date and floating)', () => {
    const dated = recurring
      .replace('DTSTART:20261001T100000Z', 'DTSTART;VALUE=DATE:20261001')
      .replace('DTEND:20261001T110000Z', 'DTEND;VALUE=DATE:20261002')
    expect(excludeOccurrenceIcs(dated, '2026-10-03')).toContain('EXDATE;VALUE=DATE:20261003')
    const floating = recurring.replace('DTSTART:20261001T100000Z', 'DTSTART:20261001T100000')
    expect(excludeOccurrenceIcs(floating, '2026-10-03T10:00:00')).toContain('EXDATE:20261003T100000')
    expect(
      excludeOccurrenceIcs(
        buildEventIcs({ summary: 'x', allDay: true, start: '2026-10-01', end: '2026-10-02' }),
        '2026-10-01',
      ),
    ).toBeNull()
  })
})
