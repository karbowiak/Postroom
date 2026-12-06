import { beforeEach, describe, expect, it, vi } from 'vitest'
import { credentials, registerAccount, saveCredentials } from '../server/lib/accounts'
import { createTestAccount } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import {
  connectionSettings,
  groupwareAccountSummaries,
  groupwareSchema,
  resolveGroupware,
  saveGroupware,
  saveSmtp,
  smtpCredentials,
  testGroupware,
} from '../server/lib/connections'
import { davCredentials, groupwareConnection } from '../server/lib/groupware-config'
import { syncDav } from '../server/lib/dav'
import { listCalendarTrash, restoreCalendarTrash } from '../server/lib/nextcloud-dav'
import { advancedDavWrite } from '../server/lib/dav-operations'
import { davTarget } from '../server/lib/dav-transport'
import { parseMailServer } from '../server/lib/server-identity'
import { listGroupwareAccounts } from '../server/lib/groupware-accounts'
import { migrateLegacyGroupware } from '../server/lib/groupware-migration'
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
beforeEach(async () => {
  await saveCredentials(account.id, { mail, nextcloud: null })
  await withAccount(account.id, async () => await db().prepare('DELETE FROM dav_collections').run())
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
        .run(kind, url, name, owner?.id ?? null)
    ).lastInsertRowid,
  )
}
async function calendar() {
  return await collection('calendar', `${caldav.url}/work/`, 'Work')
}
describe('Mail server account identities', () => {
  it('isolates identical logins on different servers, ports and case-sensitive accounts', async () => {
    const legacy = { ...mail, host: 'legacy.example.test' }
    const first = await registerAccount(legacy)
    const other = await registerAccount({ ...legacy, host: 'attacker.example.test' })
    const port = await registerAccount({ ...legacy, port: 1993 })
    const userCase = await registerAccount({ ...legacy, user: 'Provider@example.test' })
    expect(new Set([first.id, other.id, port.id, userCase.id]).size).toBe(4)
    expect((await registerAccount({ ...legacy, host: 'LEGACY.EXAMPLE.TEST.' })).id).toBe(first.id)
    expect(other.id).not.toBe(first.id)
  })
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
  it('keeps legacy Nextcloud credentials working and never returns secrets in settings', async () =>
    await withAccount(account.id, async () => {
      // A connection stored the old way moves into a groupware account, keeping its collections.
      await db().exec('DELETE FROM groupware_accounts')
      await saveCredentials(account.id, { mail, nextcloud: cloud })
      const cached = await collection('calendar', `${cloud.url}/remote.php/dav/calendars/alice/work/`, 'Work')
      await migrateLegacyGroupware()
      expect(await davCredentials('caldav')).toEqual(cloud)
      expect(
        await db()
          .prepare('SELECT connection_id FROM dav_collections WHERE id=?')
          .one<{ connection_id: number }>(cached),
      ).toEqual({ connection_id: (await listGroupwareAccounts())[0]!.id })
      expect((await credentials(account.id)).nextcloud).toBeNull()
      await migrateLegacyGroupware()
      expect(await listGroupwareAccounts()).toHaveLength(1)
      expect(await groupwareConnection()).toMatchObject({ provider: 'nextcloud' })
      expect(await groupwareAccountSummaries()).toMatchObject([{ kind: 'nextcloud', user: cloud.user }])
      expect(JSON.stringify(await groupwareAccountSummaries())).not.toContain(cloud.password)
    }))
  it('uses independent DAV credentials and supports a single enabled service', async () =>
    await withAccount(account.id, async () => {
      await saveGroupware({ provider: 'generic', caldav, carddav })
      await testGroupware((await groupwareConnection())!)
      expect(
        network.create.mock.calls.map(([options]) => [options.serverUrl, options.credentials.username]),
      ).toEqual([
        [caldav.url, caldav.user],
        [carddav.url, carddav.user],
      ])
      network.create.mockClear()
      await saveGroupware({ provider: 'generic', caldav: null, carddav })
      expect(await syncDav()).toMatchObject({ errors: [] })
      expect(network.create).toHaveBeenCalledTimes(1)
      expect(network.create.mock.calls[0]![0].defaultAccountType).toBe('carddav')
      expect(() => groupwareSchema.parse({ provider: 'generic', caldav: null, carddav: null })).toThrow()
    }))
  it('retains passwords only for the same provider, service, server and user', async () =>
    await withAccount(account.id, async () => {
      await saveGroupware({ provider: 'generic', caldav, carddav: null })
      expect(
        await resolveGroupware({ provider: 'generic', caldav: { ...caldav, password: '' }, carddav: null }),
      ).toMatchObject({ caldav })
      for (const replacement of [
        { ...caldav, url: carddav.url },
        { ...caldav, user: 'bob' },
      ]) {
        await expect(
          async () =>
            await resolveGroupware({
              provider: 'generic',
              caldav: { ...replacement, password: '' },
              carddav: null,
            }),
        ).rejects.toThrow(/password/)
      }
      await expect(
        async () =>
          await resolveGroupware({ provider: 'generic', caldav: null, carddav: { ...caldav, password: '' } }),
      ).rejects.toThrow(/password/)
      await expect(
        async () => await resolveGroupware({ provider: 'nextcloud', nextcloud: { ...caldav, password: '' } }),
      ).rejects.toThrow(/password/)
    }))
  it('clears only affected local caches when switching or disconnecting', async () =>
    await withAccount(account.id, async () => {
      await saveGroupware({ provider: 'generic', caldav, carddav })
      await calendar()
      await collection('contacts', `${carddav.url}/people/`, 'People')
      await saveGroupware({ provider: 'generic', caldav: { ...caldav, password: 'rotated' }, carddav })
      expect(await db().prepare('SELECT COUNT(*) n FROM dav_collections').get()).toEqual({ n: 2 })
      await saveGroupware({
        provider: 'generic',
        caldav: { ...caldav, url: 'https://other.example.test' },
        carddav,
      })
      expect(await db().prepare('SELECT kind FROM dav_collections').all()).toEqual([{ kind: 'contacts' }])
      await saveGroupware(null)
      expect(await groupwareConnection()).toBeNull()
      expect(await db().prepare('SELECT COUNT(*) n FROM dav_collections').get()).toEqual({ n: 0 })
    }))
  it('fences an old sync after the provider changes during its REPORT', async () =>
    await withAccount(account.id, async () => {
      await saveGroupware({ provider: 'generic', caldav, carddav: null })
      network.calendars.mockResolvedValue([
        { url: `${caldav.url}/work/`, displayName: 'Work' },
        { url: `${caldav.url}/personal/`, displayName: 'Personal' },
      ])
      network.objects.mockImplementationOnce(async () => {
        await saveGroupware({
          provider: 'generic',
          caldav: { ...caldav, url: 'https://new.example.test' },
          carddav: null,
        })
        return [{ url: `${caldav.url}/work/old.ics`, data: 'stale', etag: 'one' }]
      })
      expect(await syncDav()).toMatchObject({ processed: 0 })
      expect(await db().prepare('SELECT COUNT(*) n FROM dav_collections').get()).toEqual({ n: 0 })
      expect(await db().prepare('SELECT COUNT(*) n FROM dav_objects').get()).toEqual({ n: 0 })
    }))
  it('rejects Nextcloud trash, restore and sharing before making requests in generic mode', async () =>
    await withAccount(account.id, async () => {
      await saveGroupware({ provider: 'generic', caldav, carddav })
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
      expect(await davTarget('calendar', { collectionId: id })).toBe(`${caldav.url}/work/`)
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
