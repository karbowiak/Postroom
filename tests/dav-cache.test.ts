import { createTestGroupwareAccount } from './helpers/accounts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../server/lib/db'
import { calendarEvents, clearDavCache, contactCard, davParseStats, listContacts } from '../server/lib/dav'
vi.mock('../server/lib/embeddings', () => ({
  embed: async () => [[1, ...Array(1023).fill(0)]],
  embeddingState: () => ({ status: 'ready', error: null }),
}))
const davService = await createTestGroupwareAccount()
beforeEach(async () => {
  await db().prepare('DELETE FROM dav_collections').run()
  clearDavCache()
})
async function collection(kind: string) {
  return Number(
    (
      await db()
        .prepare('INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,?,?,?)')
        .run(davService.id, kind, `https://example.test/${kind}`, kind)
    ).lastInsertRowid,
  )
}
async function object(collectionId: number, url: string, data: string, etag: string, syncedAt: string) {
  await db()
    .prepare(
      `INSERT INTO dav_objects(collection_id,url,etag,data,synced_at) VALUES(?,?,?,?,?)
       ON CONFLICT(account_id,url) DO UPDATE SET etag=excluded.etag,data=excluded.data,synced_at=excluded.synced_at`,
    )
    .run(collectionId, url, etag, data, syncedAt)
}
const vcard = (name: string) =>
  ['BEGIN:VCARD', 'VERSION:3.0', `FN:${name}`, `EMAIL:${name.split(' ')[0]}@example.test`, 'END:VCARD'].join(
    '\r\n',
  )
const ics = (summary: string) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:one',
    'DTSTART:20261001T100000Z',
    'DTEND:20261001T110000Z',
    `SUMMARY:${summary}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
describe('DAV parse cache', () => {
  it('loads a cold directory in a batch and looks up one card without reading the directory', async () => {
    const book = await collection('contacts')
    for (let i = 0; i < 12; i++) {
      await object(book, `https://example.test/c/${i}`, vcard(`Person ${i}`), 'e1', '2026-01-01T00:00:00Z')
    }
    const id = (await db().prepare('SELECT min(id) AS id FROM dav_objects').one<{ id: number }>()).id
    const prepare = vi.spyOn(db(), 'prepare')
    try {
      expect((await contactCard(id))?.name).toBe('Person 0')
      expect(prepare).toHaveBeenCalledTimes(1)
      expect(davParseStats.parses).toBe(0)
      prepare.mockClear()
      expect((await listContacts()).total).toBe(12)
      expect(prepare).toHaveBeenCalledTimes(2)
      expect(davParseStats.parses).toBe(12)
      prepare.mockClear()
      expect((await listContacts()).total).toBe(12)
      expect(prepare).toHaveBeenCalledTimes(1)
    } finally {
      prepare.mockRestore()
    }
  })
  it('returns identical contacts from cache and re-parses a changed object only', async () => {
    const book = await collection('contacts')
    await object(book, 'https://example.test/c/1', vcard('Ada Lovelace'), 'e1', '2026-01-01T00:00:00Z')
    await object(book, 'https://example.test/c/2', vcard('Grace Hopper'), 'e1', '2026-01-01T00:00:00Z')
    const first = await listContacts()
    expect(davParseStats.parses).toBe(2)
    expect(await listContacts()).toEqual(first)
    expect((await listContacts('grace')).contacts.map(c => c.name)).toEqual(['Grace Hopper'])
    expect(davParseStats.parses).toBe(2)
    await object(book, 'https://example.test/c/2', vcard('Grace Murray'), 'e2', '2026-01-02T00:00:00Z')
    expect((await listContacts()).contacts.map(c => c.name)).toEqual(['Ada Lovelace', 'Grace Murray'])
    expect(davParseStats.parses).toBe(3)
  })
  it('returns identical events from cache and re-parses a changed object', async () => {
    const cal = await collection('calendar')
    await object(cal, 'https://example.test/e/1', ics('Before'), 'e1', '2026-01-01T00:00:00Z')
    const range = ['2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z'] as const
    const first = await calendarEvents(...range)
    expect(davParseStats.parses).toBe(1)
    expect(await calendarEvents(...range)).toEqual(first)
    expect(davParseStats.parses).toBe(1)
    await object(cal, 'https://example.test/e/1', ics('After'), 'e2', '2026-01-02T00:00:00Z')
    expect((await calendarEvents(...range)).events.map(e => e.summary)).toEqual(['After'])
    expect(davParseStats.parses).toBe(2)
  })
})
