import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestAccount } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import {
  connectionSettings,
  groupwareAccountSummaries,
  saveSmtp,
  smtpCredentials,
  testGroupware,
  testGroupwareAccount,
} from '../server/lib/connections'
import { syncDav } from '../server/lib/dav'
import { listCalendarTrash, restoreCalendarTrash } from '../server/lib/nextcloud-dav'
import { advancedDavWrite } from '../server/lib/dav-operations'
import { davTarget } from '../server/lib/dav-transport'
import { parseMailServer } from '../server/lib/server-identity'
import {
  createGroupwareAccount,
  withGroupwareAccount,
  deleteGroupwareAccount,
  updateGroupwareAccount,
  listGroupwareAccounts,
} from '../server/lib/groupware-accounts'
import { currentMailAccount, updateMailAccount } from '../server/lib/mail-accounts'
const network = vi.hoisted(() => ({
  create: vi.fn(),
  calendars: vi.fn(),
  books: vi.fn(),
  objects: vi.fn(),
  cards: vi.fn(),
}))
vi.mock('tsdav', () => ({ createDAVClient: network.create }))
const mail = {
  host: 'mail.example.test',
  port: 993,
  user: 'provider@example.test',
  password: 'fixture-mail-password',
}
const account = await createTestAccount(mail)
const cloud = { url: 'https://cloud.example.test', user: 'alice', password: 'fixture-cloud-password' }
const caldav = {
  url: 'https://calendar.example.test/dav',
  user: 'calendar-user',
  password: 'calendar-password',
}
const carddav = {
  url: 'https://contacts.example.test/dav',
  user: 'contacts-user',
  password: 'contacts-password',
}
const addService = (kind: 'nextcloud' | 'caldav' | 'carddav', login: typeof cloud) =>
  createGroupwareAccount({ kind, label: kind, ...login, syncMinutes: null })
beforeEach(async () => {
  await account.run(async () => await db().prepare('DELETE FROM groupware_accounts').run())
  network.create.mockReset().mockImplementation(async () => ({
    fetchCalendars: network.calendars,
    fetchAddressBooks: network.books,
    fetchCalendarObjects: network.objects,
    fetchVCards: network.cards,
  }))
  network.calendars.mockReset().mockResolvedValue([])
  network.books.mockReset().mockResolvedValue([])
  network.objects.mockReset().mockResolvedValue([])
  network.cards.mockReset().mockResolvedValue([])
})
/** A synchronized collection, owned by the account that provides its kind. */
async function collection(kind: 'calendar' | 'contacts', url: string, name: string) {
  const owner = (await listGroupwareAccounts()).find(item =>
    kind === 'calendar' ? item.kind !== 'carddav' : item.kind !== 'caldav',
  )
  return Number(
    (
      await db()
        .prepare('INSERT INTO dav_collections(kind,url,name,connection_id) VALUES(?,?,?,?)')
        .run(kind, url, name, owner!.id)
    ).lastInsertRowid,
  )
}
async function calendar() {
  return await collection('calendar', `${caldav.url}/work/`, 'Work')
}
describe('Mail server account identities', () => {
  it('parses encrypted IMAP endpoints and rejects URL credentials, paths and invalid ports', () => {
    expect(parseMailServer('MAIL.EXAMPLE.TEST')).toEqual({ host: mail.host, port: 993, security: 'tls' })
    expect(parseMailServer('imap://mail.example.test:1143')).toEqual({
      host: mail.host,
      port: 1143,
      security: 'starttls',
    })
    for (const input of [
      'https://mail.example.test',
      'user:password@mail.example.test',
      'mail.example.test/path',
      'mail.example.test:99999',
    ]) {
      expect(() => parseMailServer(input)).toThrow()
    }
  })
})
describe('Per-account groupware', () => {
  it('lists connected services without exposing credentials', async () =>
    account.run(async () => {
      await addService('nextcloud', cloud)
      expect(await groupwareAccountSummaries()).toMatchObject([{ kind: 'nextcloud', user: cloud.user }])
      expect(JSON.stringify(await groupwareAccountSummaries())).not.toContain(cloud.password)
    }))
  it('uses independent DAV credentials and supports a single enabled service', async () =>
    await withAccount(account.id, async () => {
      const calendar = await addService('caldav', caldav)
      await addService('carddav', carddav)
      await testGroupware({ provider: 'generic', caldav, carddav })
      expect(
        network.create.mock.calls.map(([options]) => [options.serverUrl, options.credentials.username]),
      ).toEqual([
        [caldav.url, caldav.user],
        [carddav.url, carddav.user],
      ])
      network.create.mockClear()
      await deleteGroupwareAccount(calendar.id)
      expect(await syncDav()).toMatchObject({ errors: [] })
      expect(network.create).toHaveBeenCalledTimes(1)
      expect(network.create.mock.calls[0]![0].defaultAccountType).toBe('carddav')
    }))
  it('retains the saved password only for the same service and login', async () =>
    account.run(async () => {
      const prior = await addService('caldav', caldav)
      const form = { ...prior, password: '' }
      expect((await testGroupwareAccount(form, prior.id)).dav).toEqual(caldav)
      for (const change of [{ url: carddav.url }, { user: 'bob' }]) {
        await expect(testGroupwareAccount({ ...form, ...change }, prior.id)).rejects.toThrow(/password/)
      }
      await expect(testGroupwareAccount({ ...form, kind: 'carddav' }, prior.id)).rejects.toThrow(/type/)
    }))
  it('clears only affected local caches when switching or disconnecting', async () =>
    await withAccount(account.id, async () => {
      const cal = await addService('caldav', caldav)
      const book = await addService('carddav', carddav)
      await calendar()
      await collection('contacts', `${carddav.url}/people/`, 'People')
      const rotated = await updateGroupwareAccount(cal, { ...cal, password: 'rotated' })
      expect(await db().prepare('SELECT COUNT(*) n FROM dav_collections').get()).toEqual({ n: 2 })
      await expect(
        updateGroupwareAccount(cal, { ...cal, url: 'https://other.example.test' }),
      ).rejects.toMatchObject({ statusCode: 409 })
      await updateGroupwareAccount(rotated, { ...rotated, url: 'https://other.example.test' })
      expect(await db().prepare('SELECT kind FROM dav_collections').all()).toEqual([{ kind: 'contacts' }])
      await deleteGroupwareAccount(book.id)
      await deleteGroupwareAccount(cal.id)
      expect(await listGroupwareAccounts()).toEqual([])
      expect(await db().prepare('SELECT COUNT(*) n FROM dav_collections').get()).toEqual({ n: 0 })
    }))
  it('fences an old sync after the provider changes during its REPORT', async () =>
    await withAccount(account.id, async () => {
      const cal = await addService('caldav', caldav)
      network.calendars.mockResolvedValue([
        { url: `${caldav.url}/work/`, displayName: 'Work' },
        { url: `${caldav.url}/personal/`, displayName: 'Personal' },
      ])
      network.objects.mockImplementationOnce(async () => {
        await updateGroupwareAccount(cal, { ...cal, url: 'https://new.example.test' })
        return [{ url: `${caldav.url}/work/old.ics`, data: 'stale', etag: 'one' }]
      })
      expect(await syncDav()).toMatchObject({ processed: 0 })
      expect(await db().prepare('SELECT COUNT(*) n FROM dav_collections').get()).toEqual({ n: 0 })
      expect(await db().prepare('SELECT COUNT(*) n FROM dav_objects').get()).toEqual({ n: 0 })
    }))
  it('rejects Nextcloud trash, restore and sharing before making requests in generic mode', async () =>
    await withAccount(account.id, async () => {
      const cal = await addService('caldav', caldav)
      await addService('carddav', carddav)
      await expect(listCalendarTrash()).rejects.toThrow(/requires a Nextcloud/)
      await expect(restoreCalendarTrash('123.ics', 'one')).rejects.toThrow(/requires a Nextcloud/)
      const id = await calendar()
      await expect(
        advancedDavWrite('calendar', {
          collectionId: id,
          method: 'POST',
          body: '<share/>',
          confirmCollectionDelete: false,
        }),
      ).rejects.toThrow(/requires a Nextcloud/)
      await expect(
        advancedDavWrite('calendar', {
          collectionId: id,
          method: 'ACL',
          body: '<acl/>',
          confirmCollectionDelete: false,
        }),
      ).rejects.toThrow(/requires a Nextcloud/)
      expect(network.create).not.toHaveBeenCalled()
      expect(await withGroupwareAccount(cal, () => davTarget('calendar', { collectionId: id }))).toBe(
        `${caldav.url}/work/`,
      )
    }))
})
describe('Per-account SMTP configuration', () => {
  it('uses an independent SMTP host and credentials, or the latest mail password', async () =>
    await withAccount(account.id, async () => {
      await saveSmtp({
        host: 'SMTP.EXAMPLE.TEST.',
        port: 1587,
        security: 'starttls',
        user: 'smtp-user',
        password: 'smtp-password',
        useMailCredentials: false,
      })
      expect(await smtpCredentials()).toMatchObject({
        host: 'smtp.example.test',
        port: 1587,
        user: 'smtp-user',
        password: 'smtp-password',
      })
      expect(JSON.stringify(await connectionSettings())).not.toContain('smtp-password')
      await expect(
        async () =>
          await saveSmtp({
            host: 'other.example.test',
            port: 465,
            security: 'tls',
            user: 'smtp-user',
            useMailCredentials: false,
          }),
      ).rejects.toThrow(/password/)
      await saveSmtp({
        host: 'smtp.example.test',
        port: 465,
        security: 'tls',
        user: '',
        useMailCredentials: true,
      })
      // A new mailbox password reaches SMTP when it shares the mail login.
      await updateMailAccount((await currentMailAccount())!, { password: 'new-mail-password' })
      expect((await smtpCredentials()).password).toBe('new-mail-password')
    }))
})
