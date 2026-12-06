import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestAccount } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import {
  creationCollectionId,
  groupwarePreferenceSettings,
  groupwarePreferences,
  groupwarePreferencesSchema,
  preferredCollectionId,
  saveGroupwarePreferences,
} from '../server/lib/groupware-preferences'
import { createEvent } from '../server/lib/calendar-write'
import { createContact } from '../server/lib/contacts-write'
import { createMcpEvent } from '../server/lib/mcp-calendar'
import { putDavObject } from '../server/lib/mcp-dav'
import { syncDav } from '../server/lib/dav'
import { syncRunHistory } from '../server/lib/sync-runs'
import {
  createGroupwareAccount,
  updateGroupwareAccount,
  deleteGroupwareAccount,
  listGroupwareAccounts,
  markGroupwareSynced,
  syncDue,
} from '../server/lib/groupware-accounts'
const remote = vi.hoisted(() => ({ create: vi.fn(), put: vi.fn(), calendars: vi.fn(), books: vi.fn() }))
vi.mock('tsdav', () => ({ createDAVClient: remote.create }))
const mail = { host: 'mail.example.test', port: 993, user: 'defaults@example.test', password: 'fixture' }
const alice = await createTestAccount(mail)
const bob = await createTestAccount({ ...mail, user: 'other-defaults@example.test' })
const dav = { url: 'https://dav.example.test', user: 'fixture', password: 'fixture' }
let add: (kind: string, name: string) => Promise<number>
let work = 0
let personal = 0
let people = 0
beforeEach(
  async () =>
    await withAccount(alice.id, async () => {
      await db().exec(
        "DELETE FROM dav_collections; DELETE FROM sync_runs; DELETE FROM app_settings WHERE key='groupware.preferences'",
      )
      await db().exec('DELETE FROM groupware_accounts')
      for (const kind of ['caldav', 'carddav'] as const) {
        await createGroupwareAccount({ kind, label: kind, ...dav, syncMinutes: null })
      }
      add = async (kind: string, name: string) =>
        Number(
          (
            await db()
              .prepare('INSERT INTO dav_collections(kind,url,name,connection_id) VALUES(?,?,?,?)')
              .run(
                kind,
                `${dav.url}/${name}/`,
                name,
                (await listGroupwareAccounts()).find(
                  account => account.kind === (kind === 'calendar' ? 'caldav' : 'carddav'),
                )!.id,
              )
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
  return {
    defaultCalendarId: work,
    defaultAddressBookId: people,
    syncIntervalMinutes: minutes,
    showEventMaps: true,
  }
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
          .prepare("SELECT owner FROM leases WHERE name LIKE 'sync:dav:%'")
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
        showEventMaps: true,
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
      const restored = await add('calendar', 'Work')
      expect(await preferredCollectionId('calendar')).toBe(restored)
      const accounts = await listGroupwareAccounts()
      const calendar = accounts.find(item => item.kind === 'caldav')!
      await updateGroupwareAccount(calendar, { ...calendar, user: 'other' })
      expect(await groupwarePreferences()).toEqual({ ...defaults(), defaultCalendarId: null })
      for (const account of accounts) await deleteGroupwareAccount(account.id)
      expect(await groupwarePreferences()).toEqual({
        defaultCalendarId: null,
        defaultAddressBookId: null,
        syncIntervalMinutes: 15,
        showEventMaps: true,
      })
    }))
  it('requires a destination when no default is configured and lets explicit choices override defaults', async () =>
    await withAccount(alice.id, async () => {
      await expect(async () => await creationCollectionId('calendar')).rejects.toThrow(
        /set a default in Settings → Calendar & contacts → Defaults & sync/,
      )
      await saveGroupwarePreferences(defaults())
      expect(await creationCollectionId('calendar')).toBe(work)
      expect(await creationCollectionId('calendar', personal)).toBe(personal)
    }))
  it('uses defaults for UI and MCP event/contact creation and respects explicit destinations', async () =>
    await withAccount(alice.id, async () => {
      await saveGroupwarePreferences(defaults())
      const event = { summary: 'Planning', allDay: true, start: '2026-11-01', end: '2026-11-02' }
      expect((await createEvent(event))?.calendarId).toBe(work)
      expect((await createEvent({ ...event, calendarId: personal }))?.calendarId).toBe(personal)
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
  it('syncs an account when requested, new, or past its own or the default interval', () => {
    const now = Date.parse('2026-11-01T12:00:00Z')
    const account = { syncedAt: now - 10 * 60000, syncRequestedAt: null, syncMinutes: null } as never
    expect(syncDue({ ...(account as object), syncedAt: null } as never, 15, now)).toBe(true)
    expect(syncDue(account, 15, now)).toBe(false)
    expect(syncDue(account, 5, now)).toBe(true)
    expect(syncDue({ ...(account as object), syncMinutes: 60 } as never, 5, now)).toBe(false)
    expect(syncDue({ ...(account as object), syncMinutes: 0 } as never, 5, now + 86400000)).toBe(false)
    expect(syncDue({ ...(account as object), syncRequestedAt: now - 60000 } as never, 60, now)).toBe(true)
  })
  it('skips network and sync history when not due, while manual refresh bypasses the timer', async () =>
    await withAccount(alice.id, async () => {
      await saveGroupwarePreferences(defaults(60))
      await run(new Date().toISOString())
      for (const account of await listGroupwareAccounts()) await markGroupwareSynced(account.id, null)
      expect(await syncDav({ scheduled: true })).toMatchObject({ processed: 0, accounts: [] })
      expect(remote.create).not.toHaveBeenCalled()
      expect(await db().prepare('SELECT COUNT(*) n FROM sync_runs').get()).toEqual({ n: 1 })
      expect(await syncDav()).toMatchObject({ processed: 0, errors: [] })
      // One run per account: the CalDAV and the CardDAV account each record their own.
      expect(remote.create).toHaveBeenCalledTimes(2)
      expect(await db().prepare('SELECT COUNT(*) n FROM sync_runs').get()).toEqual({ n: 3 })
    }))
})
