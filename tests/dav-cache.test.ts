import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { db } from '../server/lib/db'
import { databasePath } from '../server/lib/config'
import { calendarEvents, clearDavCache, davParseStats, listContacts } from '../server/lib/dav'

vi.mock('../server/lib/embeddings', () => ({
  embed: async () => [[1, ...Array(1023).fill(0)]],
  embeddingState: () => ({ status: 'ready', error: null }),
}))

beforeEach(() => {
  db().prepare('DELETE FROM dav_collections').run()
  clearDavCache()
})
afterAll(() => {
  db().close()
  rmSync(dirname(databasePath), { recursive: true, force: true })
})

function collection(kind: string) {
  return Number(
    db()
      .prepare('INSERT INTO dav_collections(kind,url,name) VALUES(?,?,?)')
      .run(kind, `https://example.test/${kind}`, kind).lastInsertRowid,
  )
}
function object(collectionId: number, url: string, data: string, etag: string, syncedAt: string) {
  db()
    .prepare(
      `INSERT INTO dav_objects(collection_id,url,etag,data,synced_at) VALUES(?,?,?,?,?)
       ON CONFLICT(url) DO UPDATE SET etag=excluded.etag,data=excluded.data,synced_at=excluded.synced_at`,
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
  it('returns identical contacts from cache and re-parses a changed object only', () => {
    const book = collection('contacts')
    object(book, 'https://example.test/c/1', vcard('Ada Lovelace'), 'e1', '2026-01-01T00:00:00Z')
    object(book, 'https://example.test/c/2', vcard('Grace Hopper'), 'e1', '2026-01-01T00:00:00Z')
    const first = listContacts()
    expect(davParseStats.parses).toBe(2)
    expect(listContacts()).toEqual(first)
    expect(listContacts('grace').contacts.map(c => c.name)).toEqual(['Grace Hopper'])
    expect(davParseStats.parses).toBe(2)
    object(book, 'https://example.test/c/2', vcard('Grace Murray'), 'e2', '2026-01-02T00:00:00Z')
    expect(listContacts().contacts.map(c => c.name)).toEqual(['Ada Lovelace', 'Grace Murray'])
    expect(davParseStats.parses).toBe(3)
  })

  it('returns identical events from cache and re-parses a changed object', () => {
    const cal = collection('calendar')
    object(cal, 'https://example.test/e/1', ics('Before'), 'e1', '2026-01-01T00:00:00Z')
    const range = ['2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z'] as const
    const first = calendarEvents(...range)
    expect(davParseStats.parses).toBe(1)
    expect(calendarEvents(...range)).toEqual(first)
    expect(davParseStats.parses).toBe(1)
    object(cal, 'https://example.test/e/1', ics('After'), 'e2', '2026-01-02T00:00:00Z')
    expect(calendarEvents(...range).events.map(e => e.summary)).toEqual(['After'])
    expect(davParseStats.parses).toBe(2)
  })
})
