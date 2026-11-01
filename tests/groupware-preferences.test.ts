import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerAccount } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import { saveGroupware } from '../server/lib/connections'
import {
  creationCollectionId,
  groupwarePreferenceSettings,
  groupwarePreferences,
  groupwarePreferencesSchema,
  groupwareSyncDue,
  preferredCollectionId,
  saveGroupwarePreferences,
} from '../server/lib/groupware-preferences'
import { createEvent } from '../server/lib/calendar-write'
import { createContact } from '../server/lib/contacts-write'
import { createMcpEvent } from '../server/lib/mcp-calendar'
import { putDavObject } from '../server/lib/mcp-dav'
import { syncDav } from '../server/lib/dav'
import { syncRunHistory } from '../server/lib/sync-runs'
const remote = vi.hoisted(() => ({ create: vi.fn(), put: vi.fn(), calendars: vi.fn(), books: vi.fn() }))
vi.mock('tsdav', () => ({ createDAVClient: remote.create }))
const mail = { host: 'mail.example.test', port: 993, user: 'defaults@example.test', password: 'fixture' }
const alice = await registerAccount(mail)
const bob = await registerAccount({ ...mail, user: 'other-defaults@example.test' })
const dav = { url: 'https://dav.example.test', user: 'fixture', password: 'fixture' }
let work = 0
let personal = 0
let people = 0
beforeEach(
  async () =>
    await withAccount(alice.id, async () => {
      await db().exec(
        "DELETE FROM dav_collections; DELETE FROM sync_runs; DELETE FROM app_settings WHERE key='groupware.preferences'",
      )
      await saveGroupware({ provider: 'generic', caldav: dav, carddav: dav })
      const add = async (kind: string, name: string) =>
        Number(
          (
            await db()
              .prepare('INSERT INTO dav_collections(kind,url,name) VALUES(?,?,?)')
              .run(kind, `${dav.url}/${name}/`, name)
          ).lastInsertRowid,
        )
      work = await add('calendar', 'Work')
      personal = await add('calendar', 'Personal')
      people = await add('contacts', 'People')
      remote.create.mockReset().mockImplementation(async () => ({
        createObject: remote.put,
        fetchCalendars: remote.calendars,
        fetchAddressBooks: remote.books,
      }))
      remote.put
        .mockReset()
        .mockImplementation(async () => new Response(null, { status: 201, headers: { ETag: '"one"' } }))
      remote.calendars.mockReset().mockResolvedValue([])
      remote.books.mockReset().mockResolvedValue([])
    }),
)
function defaults(minutes = 15) {
  return { defaultCalendarId: work, defaultAddressBookId: people, syncIntervalMinutes: minutes }
}
async function run(startedAt: string, source = 'groupware') {
  await db()
    .prepare('INSERT INTO sync_runs(id,source,status,started_at) VALUES(?,?,?,?)')
    .run(crypto.randomUUID(), source, 'success', startedAt)
}
describe('Groupware defaults', () => {
  it('ties a running groupware sync to its worker lease', async () =>
    await withAccount(alice.id, async () => {
      remote.calendars.mockImplementationOnce(async () => {
        const runs = await syncRunHistory()
        const lease = await db()
          .prepare("SELECT owner FROM leases WHERE name='sync:dav'")
          .one<{ owner: string }>()
        expect(runs.find(run => run.status === 'running')?.id).toBe(lease.owner)
        return []
      })
      await syncDav()
      expect((await syncRunHistory()).every(run => run.status !== 'running')).toBe(true)
    }))
  it('saves account-specific destinations and validates kind and sync intervals', async () =>
    await withAccount(alice.id, async () => {
      expect(await groupwarePreferences()).toEqual({
        defaultCalendarId: null,
        defaultAddressBookId: null,
        syncIntervalMinutes: 5,
      })
      await saveGroupwarePreferences(defaults())
      expect(await groupwarePreferences()).toEqual(defaults())
      expect((await withAccount(bob.id, groupwarePreferences)).defaultCalendarId).toBeNull()
      await expect(
        async () => await saveGroupwarePreferences({ ...defaults(), defaultCalendarId: people }),
      ).rejects.toThrow(/correct type/)
      await expect(
        async () => await saveGroupwarePreferences({ ...defaults(), defaultAddressBookId: 99999 }),
      ).rejects.toThrow(/destination/)
      expect(groupwarePreferencesSchema.safeParse({ ...defaults(), syncIntervalMinutes: 2 }).success).toBe(
        false,
      )
      expect((await groupwarePreferenceSettings()).calendars).toHaveLength(2)
    }))
  it('persists destination URLs across cache reindexing and clears defaults on provider changes', async () =>
    await withAccount(alice.id, async () => {
      await saveGroupwarePreferences(defaults())
      await db().prepare('DELETE FROM dav_collections WHERE id=?').run(work)
      expect(await preferredCollectionId('calendar')).toBeNull()
      const restored = Number(
        (
          await db()
            .prepare('INSERT INTO dav_collections(kind,url,name) VALUES(?,?,?)')
            .run('calendar', `${dav.url}/Work/`, 'Work')
        ).lastInsertRowid,
      )
      expect(await preferredCollectionId('calendar')).toBe(restored)
      await saveGroupware({ provider: 'generic', caldav: { ...dav, user: 'other' }, carddav: dav })
      expect(await groupwarePreferences()).toEqual({ ...defaults(), defaultCalendarId: null })
      await saveGroupware(null)
      expect(await groupwarePreferences()).toEqual({
        defaultCalendarId: null,
        defaultAddressBookId: null,
        syncIntervalMinutes: 15,
      })
    }))
  it('requires a destination when no default is configured and lets explicit choices override defaults', async () =>
    await withAccount(alice.id, async () => {
      await expect(async () => await creationCollectionId('calendar')).rejects.toThrow(/set a default/)
      await saveGroupwarePreferences(defaults())
      expect(await creationCollectionId('calendar')).toBe(work)
      expect(await creationCollectionId('calendar', personal)).toBe(personal)
    }))
  it('uses defaults for UI and MCP event/contact creation and respects explicit destinations', async () =>
    await withAccount(alice.id, async () => {
      await saveGroupwarePreferences(defaults())
      const event = { summary: 'Planning', allDay: true, start: '2026-11-01', end: '2026-11-02' }
      expect((await createEvent(event)).calendarId).toBe(work)
      expect((await createEvent({ ...event, calendarId: personal })).calendarId).toBe(personal)
      expect((await createMcpEvent(event)).collectionId).toBe(work)
      expect(
        (await createContact({ displayName: 'Fixture Person', fields: [], photo: null })).addressBookId,
      ).toBe(people)
      expect(
        (
          await putDavObject('contacts', {
            data: 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:raw-default\r\nFN:Raw default\r\nEND:VCARD',
          })
        ).collectionId,
      ).toBe(people)
      expect(remote.put).toHaveBeenCalledTimes(5)
    }))
})
describe('Per-account groupware schedule', () => {
  it('honors the interval, including legacy sync history, without changing other accounts', async () =>
    await withAccount(alice.id, async () => {
      const now = Date.parse('2026-11-01T12:00:00Z')
      await saveGroupwarePreferences(defaults(15))
      expect(await groupwareSyncDue(now)).toBe(true)
      await run('2026-11-01T11:50:00Z', 'nextcloud')
      expect(await groupwareSyncDue(now)).toBe(false)
      expect(await groupwareSyncDue(now + 5 * 60000)).toBe(true)
      await saveGroupwarePreferences(defaults(1))
      expect(await groupwareSyncDue(now)).toBe(true)
      await saveGroupwarePreferences(defaults(0))
      expect(await groupwareSyncDue(now + 86400000)).toBe(false)
      expect((await withAccount(bob.id, groupwarePreferences)).syncIntervalMinutes).toBe(5)
    }))
  it('skips network and sync history when not due, while manual refresh bypasses the timer', async () =>
    await withAccount(alice.id, async () => {
      await saveGroupwarePreferences(defaults(60))
      await run(new Date().toISOString())
      expect(await syncDav({ scheduled: true })).toMatchObject({ skipped: true })
      expect(remote.create).not.toHaveBeenCalled()
      expect(await db().prepare('SELECT COUNT(*) n FROM sync_runs').get()).toEqual({ n: 1 })
      expect(await syncDav()).toMatchObject({ processed: 0, errors: [] })
      expect(remote.create).toHaveBeenCalledTimes(2)
      expect(await db().prepare('SELECT COUNT(*) n FROM sync_runs').get()).toEqual({ n: 2 })
    }))
})
