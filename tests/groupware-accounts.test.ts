import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestAccount } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import { saveGroupwarePreferences } from '../server/lib/groupware-preferences'
import { listDavCollections, syncDav } from '../server/lib/dav'
import { davCreate } from '../server/lib/dav-write'
import { removeGroupwareAccount, saveGroupwareAccount } from '../server/lib/connections'
import {
  getGroupwareAccount,
  inAccountScope,
  listGroupwareAccounts,
  requestGroupwareSync,
  syncDue,
} from '../server/lib/groupware-accounts'
import { transferDavObject } from '../server/lib/dav-transfer'
import { accountJobs } from '../server/lib/background-jobs'
import { status } from '../server/lib/status'

const network = vi.hoisted(() => ({
  create: vi.fn(),
  calendars: vi.fn(),
  books: vi.fn(),
  objects: vi.fn(),
  cards: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
}))
vi.mock('tsdav', () => ({ createDAVClient: network.create }))
const owner = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'several-accounts@example.test',
  password: 'fixture',
})
const work = { kind: 'caldav' as const, label: 'Work', url: 'https://work.example.test/dav', user: 'w' }
const family = { kind: 'caldav' as const, label: 'Family', url: 'https://family.example.test/dav', user: 'f' }
const people = {
  kind: 'carddav' as const,
  label: 'People',
  url: 'https://people.example.test/dav',
  user: 'p',
}
const add = async (input: typeof work | typeof people, password = `${input.user}-secret`) =>
  await saveGroupwareAccount({ ...input, password, syncMinutes: null }, 'create')

beforeEach(async () =>
  withAccount(owner.id, async () => {
    await db().exec('DELETE FROM groupware_accounts; DELETE FROM dav_collections; DELETE FROM sync_runs')
    // Each server lists one collection under its own URL, with one object in it.
    network.create.mockReset().mockImplementation(async (options: { serverUrl: string }) => ({
      fetchCalendars: async () => network.calendars(options.serverUrl),
      fetchAddressBooks: async () => network.books(options.serverUrl),
      fetchCalendarObjects: async () => network.objects(options.serverUrl),
      fetchVCards: async () => network.cards(options.serverUrl),
      createObject: async (input: unknown) => network.put(options.serverUrl, input),
      deleteObject: async (input: unknown) => network.remove(options.serverUrl, input),
    }))
    network.calendars
      .mockReset()
      .mockImplementation(async (url: string) => [{ url: `${url}/main/`, displayName: 'Main' }])
    network.books
      .mockReset()
      .mockImplementation(async (url: string) => [{ url: `${url}/book/`, displayName: 'Book' }])
    network.objects
      .mockReset()
      .mockImplementation(async (url: string) => [
        { url: `${url}/main/one.ics`, etag: '"1"', data: 'BEGIN:VCALENDAR' },
      ])
    network.cards
      .mockReset()
      .mockImplementation(async (url: string) => [
        { url: `${url}/book/one.vcf`, etag: '"1"', data: 'BEGIN:VCARD' },
      ])
    network.put.mockReset().mockResolvedValue(new Response(null, { status: 201, headers: { ETag: '"2"' } }))
    network.remove.mockReset().mockResolvedValue(new Response(null, { status: 204 }))
  }),
)
const collections = async () =>
  await db()
    .prepare(
      'SELECT c.url,c.connection_id,count(o.id)::int AS objects FROM dav_collections c LEFT JOIN dav_objects o ON o.collection_id=c.id GROUP BY c.account_id,c.id ORDER BY c.url',
    )
    .all<{ url: string; connection_id: number; objects: number }>()

describe('several groupware accounts', () => {
  it('sync side by side, each owning its own collections, and show Calendar and Contacts', async () =>
    withAccount(owner.id, async () => {
      expect((await status()).groupware).toMatchObject({
        configured: false,
        calendar: false,
        contacts: false,
      })
      const a = await add(work)
      expect((await status()).groupware).toMatchObject({ calendar: true, contacts: false, label: 'Work' })
      const b = await add(family)
      const c = await add(people)
      const result = await syncDav()
      expect(result).toMatchObject({ errors: [] })
      expect(await collections()).toEqual([
        { url: `${family.url}/main/`, connection_id: b.id, objects: 1 },
        { url: `${people.url}/book/`, connection_id: c.id, objects: 1 },
        { url: `${work.url}/main/`, connection_id: a.id, objects: 1 },
      ])
      expect((await status()).groupware).toMatchObject({
        calendar: true,
        contacts: true,
        label: 'Groupware',
        accounts: 3,
      })
      // Each server was asked with its own login.
      expect(
        network.create.mock.calls.map(([options]) => [options.serverUrl, options.credentials.username]),
      ).toEqual(
        expect.arrayContaining([
          [work.url, 'w'],
          [family.url, 'f'],
          [people.url, 'p'],
        ]),
      )
      expect((await getGroupwareAccount(a.id)).syncedAt).not.toBeNull()
    }))

  it('lists calendars and address books in account order with the selected defaults', async () =>
    withAccount(owner.id, async () => {
      const first = await add(work)
      const second = await add(family)
      const book = await add(people)
      await syncDav()
      const extra = await db()
        .prepare(
          "INSERT INTO dav_collections(connection_id,kind,url,name,color) VALUES(?,'calendar','https://fixture.test/work/zulu/','Zulu','#123456')",
        )
        .run(second.id)
      const books = await listDavCollections('contacts')
      await saveGroupwarePreferences({
        defaultAddressBookId: books[0]!.id,
        defaultCalendarId: extra.lastInsertRowid,
        syncIntervalMinutes: 5,
      })
      expect(await listDavCollections('calendar')).toEqual([
        {
          id: expect.any(Number),
          accountId: first.id,
          accountLabel: 'Work',
          name: 'Main',
          color: null,
          writable: true,
          isDefault: false,
        },
        {
          id: expect.any(Number),
          accountId: second.id,
          accountLabel: 'Family',
          name: 'Main',
          color: null,
          writable: true,
          isDefault: false,
        },
        {
          id: extra.lastInsertRowid,
          accountId: second.id,
          accountLabel: 'Family',
          name: 'Zulu',
          color: '#123456',
          writable: true,
          isDefault: true,
        },
      ])
      expect(await listDavCollections('contacts')).toEqual([
        { id: books[0]!.id, accountId: book.id, accountLabel: 'People', name: 'Book', isDefault: true },
      ])
    }))

  it('writes through the account that owns the collection', async () =>
    withAccount(owner.id, async () => {
      await add(work)
      const b = await add(family)
      await syncDav()
      const target = await db()
        .prepare('SELECT id FROM dav_collections WHERE connection_id=?')
        .one<{ id: number }>(b.id)
      network.create.mockClear()
      await davCreate('calendar', target.id, 'new.ics', 'BEGIN:VCALENDAR')
      expect(network.create.mock.calls[0]![0]).toMatchObject({
        serverUrl: family.url,
        credentials: { username: 'f', password: 'f-secret' },
      })
      expect(network.put.mock.calls[0]![0]).toBe(family.url)
    }))

  it('moves items between accounts: create there, confirm it exists, then remove the original', async () =>
    withAccount(owner.id, async () => {
      const a = await add(work)
      const b = await add(family)
      await syncDav()
      const source = await db()
        .prepare(
          'SELECT o.id,o.etag FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE c.connection_id=?',
        )
        .one<{ id: number; etag: string }>(a.id)
      const destination = await db()
        .prepare('SELECT id FROM dav_collections WHERE connection_id=?')
        .one<{ id: number }>(b.id)
      const result = await transferDavObject('calendar', source.id, source.etag, destination.id, false)
      expect(result).toMatchObject({ transferred: true, copied: false, acrossAccounts: true })
      expect(network.put.mock.calls[0]![0]).toBe(family.url)
      expect(network.remove.mock.calls[0]![0]).toBe(work.url)
      expect(await db().prepare('SELECT 1 AS found FROM dav_objects WHERE id=?').get(source.id)).toBeNull()
      expect(
        await db()
          .prepare(
            'SELECT 1 AS found FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE c.connection_id=? AND o.url=?',
          )
          .get(b.id, `${family.url}/main/one.ics`),
      ).toBeTruthy()
      await expect(inAccountScope(undefined, 'calendar', async () => 'x')).rejects.toThrow(/choose one/)
      expect(await inAccountScope(b.id, 'calendar', async () => 'family')).toBe('family')
    }))

  it('keeps the original when the destination does not confirm the copy', async () =>
    withAccount(owner.id, async () => {
      const a = await add(work)
      const b = await add(family)
      await syncDav()
      const source = await db()
        .prepare(
          'SELECT o.id,o.etag FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE c.connection_id=?',
        )
        .one<{ id: number; etag: string }>(a.id)
      const destination = await db()
        .prepare('SELECT id FROM dav_collections WHERE connection_id=?')
        .one<{ id: number }>(b.id)
      network.objects.mockImplementation(async () => [])
      await expect(
        transferDavObject('calendar', source.id, source.etag, destination.id, false),
      ).rejects.toThrow(/left where it was/)
      expect(network.remove).not.toHaveBeenCalled()
      expect(await db().prepare('SELECT 1 AS found FROM dav_objects WHERE id=?').get(source.id)).toBeTruthy()
    }))

  it('removes only the removed account and replaces collections when the login changes', async () =>
    withAccount(owner.id, async () => {
      const a = await add(work)
      const b = await add(family)
      await syncDav()
      await removeGroupwareAccount(a.id)
      expect((await collections()).map(row => row.connection_id)).toEqual([b.id])
      // A new password keeps what is cached; a new server starts again.
      await saveGroupwareAccount({ ...family, password: 'rotated', syncMinutes: null }, b.id)
      expect(await collections()).toHaveLength(1)
      await saveGroupwareAccount(
        { ...family, url: 'https://moved.example.test/dav', password: 'rotated', syncMinutes: 60 },
        b.id,
      )
      expect(await collections()).toHaveLength(0)
      expect(await getGroupwareAccount(b.id)).toMatchObject({
        url: 'https://moved.example.test/dav',
        syncMinutes: 60,
      })
      await expect(
        saveGroupwareAccount({ ...people, password: 'x', syncMinutes: null }, b.id),
      ).rejects.toThrow(/cannot change/)
    }))

  it('fails the job and keeps the failed manual service due for retry', async () =>
    owner.run(async () => {
      const a = await add(work)
      await add(people)
      await db().prepare('UPDATE groupware_accounts SET sync_minutes=0').run()
      network.calendars.mockClear()
      network.books.mockClear()
      network.calendars.mockRejectedValueOnce(new Error('Unavailable'))
      await expect(accountJobs['dav:sync'].run({})).rejects.toThrow(`DAV service ${a.id}`)
      expect(syncDue(await getGroupwareAccount(a.id), 0)).toBe(true)
      await accountJobs['dav:sync'].run({})
      expect(network.books).toHaveBeenCalledTimes(1)
      expect(network.calendars).toHaveBeenCalledTimes(2)
    }))

  it('schedules each account on its own interval and syncs requested ones', async () =>
    withAccount(owner.id, async () => {
      const a = await add(work)
      await add(family)
      await syncDav()
      const [first, second] = await listGroupwareAccounts()
      expect([syncDue(first!, 15), syncDue(second!, 15)]).toEqual([false, false])
      await requestGroupwareSync(a.id)
      network.create.mockClear()
      const result = await syncDav({ scheduled: true })
      expect(result.accounts?.map(item => item.accountId)).toEqual([a.id])
      expect(network.create).toHaveBeenCalledTimes(1)
    }))
})
