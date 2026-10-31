import { beforeEach, describe, expect, it, vi } from 'vitest'
import { credentials, registerAccount, saveCredentials } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import {
  connectionSettings,
  groupwareSchema,
  groupwareSettings,
  resolveGroupware,
  saveGroupware,
  saveSmtp,
  smtpCredentials,
  testGroupware,
} from '../server/lib/connections'
import { davCredentials, groupwareConnection } from '../server/lib/groupware-config'
import { syncDav } from '../server/lib/dav'
import {
  advancedDavWrite,
  davTarget,
  listCalendarTrash,
  restoreCalendarTrash,
} from '../server/lib/nextcloud-dav'
import { parseMailServer } from '../server/lib/server-identity'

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
const account = registerAccount(mail)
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

beforeEach(() => {
  saveCredentials(account.id, { mail, nextcloud: null })
  withAccount(account.id, () => db().prepare('DELETE FROM dav_collections').run())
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
function calendar() {
  return Number(
    db()
      .prepare('INSERT INTO dav_collections(kind,url,name) VALUES(?,?,?)')
      .run('calendar', `${caldav.url}/work/`, 'Work').lastInsertRowid,
  )
}
describe('Mail server account identities', () => {
  it('isolates identical logins on different servers, ports and case-sensitive accounts', () => {
    const other = registerAccount({ ...mail, host: 'attacker.example.test' })
    const port = registerAccount({ ...mail, port: 1993 })
    const userCase = registerAccount({ ...mail, user: 'Provider@example.test' })
    expect(new Set([account.id, other.id, port.id, userCase.id]).size).toBe(4)
    expect(credentials(account.id).mail.password).toBe(mail.password)
    expect(registerAccount({ ...mail, host: 'MAIL.EXAMPLE.TEST.' }).id).toBe(account.id)
    expect(other.database_path).not.toBe(account.database_path)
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
  it('keeps legacy Nextcloud credentials working and never returns secrets in settings', () =>
    withAccount(account.id, () => {
      saveCredentials(account.id, { mail, nextcloud: cloud })
      expect(davCredentials('caldav')).toEqual(cloud)
      expect(groupwareSettings()).toMatchObject({
        provider: 'nextcloud',
        configured: true,
        features: { trash: true },
      })
      expect(JSON.stringify(groupwareSettings())).not.toContain(cloud.password)
    }))
  it('uses independent DAV credentials and supports a single enabled service', async () =>
    withAccount(account.id, async () => {
      saveGroupware({ provider: 'generic', caldav, carddav })
      await testGroupware(groupwareConnection()!)
      expect(
        network.create.mock.calls.map(([options]) => [options.serverUrl, options.credentials.username]),
      ).toEqual([
        [caldav.url, caldav.user],
        [carddav.url, carddav.user],
      ])
      network.create.mockClear()
      saveGroupware({ provider: 'generic', caldav: null, carddav })
      expect(await syncDav()).toMatchObject({ errors: [] })
      expect(network.create).toHaveBeenCalledTimes(1)
      expect(network.create.mock.calls[0]![0].defaultAccountType).toBe('carddav')
      expect(() => groupwareSchema.parse({ provider: 'generic', caldav: null, carddav: null })).toThrow()
    }))
  it('retains passwords only for the same provider, service, server and user', () =>
    withAccount(account.id, () => {
      saveGroupware({ provider: 'generic', caldav, carddav: null })
      expect(
        resolveGroupware({ provider: 'generic', caldav: { ...caldav, password: '' }, carddav: null }),
      ).toMatchObject({ caldav })
      for (const replacement of [
        { ...caldav, url: carddav.url },
        { ...caldav, user: 'bob' },
      ]) {
        expect(() =>
          resolveGroupware({ provider: 'generic', caldav: { ...replacement, password: '' }, carddav: null }),
        ).toThrow(/password/)
      }
      expect(() =>
        resolveGroupware({ provider: 'generic', caldav: null, carddav: { ...caldav, password: '' } }),
      ).toThrow(/password/)
      expect(() =>
        resolveGroupware({ provider: 'nextcloud', nextcloud: { ...caldav, password: '' } }),
      ).toThrow(/password/)
    }))
  it('clears only affected local caches when switching or disconnecting', () =>
    withAccount(account.id, () => {
      saveGroupware({ provider: 'generic', caldav, carddav })
      calendar()
      db()
        .prepare('INSERT INTO dav_collections(kind,url,name) VALUES(?,?,?)')
        .run('contacts', `${carddav.url}/people/`, 'People')
      saveGroupware({ provider: 'generic', caldav: { ...caldav, password: 'rotated' }, carddav })
      expect(db().prepare('SELECT COUNT(*) n FROM dav_collections').get()).toEqual({ n: 2 })
      saveGroupware({
        provider: 'generic',
        caldav: { ...caldav, url: 'https://other.example.test' },
        carddav,
      })
      expect(db().prepare('SELECT kind FROM dav_collections').all()).toEqual([{ kind: 'contacts' }])
      saveGroupware(null)
      expect(groupwareConnection()).toBeNull()
      expect(db().prepare('SELECT COUNT(*) n FROM dav_collections').get()).toEqual({ n: 0 })
    }))
  it('fences an old sync after the provider changes during its REPORT', async () =>
    withAccount(account.id, async () => {
      saveGroupware({ provider: 'generic', caldav, carddav: null })
      network.calendars.mockResolvedValue([
        { url: `${caldav.url}/work/`, displayName: 'Work' },
        { url: `${caldav.url}/personal/`, displayName: 'Personal' },
      ])
      network.objects.mockImplementationOnce(async () => {
        saveGroupware({
          provider: 'generic',
          caldav: { ...caldav, url: 'https://new.example.test' },
          carddav: null,
        })
        return [{ url: `${caldav.url}/work/old.ics`, data: 'stale', etag: 'one' }]
      })
      expect(await syncDav()).toMatchObject({ processed: 0 })
      expect(db().prepare('SELECT COUNT(*) n FROM dav_collections').get()).toEqual({ n: 0 })
      expect(db().prepare('SELECT COUNT(*) n FROM dav_objects').get()).toEqual({ n: 0 })
    }))
  it('rejects Nextcloud trash, restore and sharing before making requests in generic mode', async () =>
    withAccount(account.id, async () => {
      saveGroupware({ provider: 'generic', caldav, carddav })
      await expect(listCalendarTrash()).rejects.toThrow(/requires a Nextcloud/)
      await expect(restoreCalendarTrash('123.ics', 'one')).rejects.toThrow(/requires a Nextcloud/)
      const id = calendar()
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
  it('uses an independent SMTP host and credentials, or the latest mail password', () =>
    withAccount(account.id, () => {
      saveSmtp({
        host: 'SMTP.EXAMPLE.TEST.',
        port: 1587,
        security: 'starttls',
        user: 'smtp-user',
        password: 'smtp-password',
        useMailCredentials: false,
      })
      expect(smtpCredentials()).toMatchObject({
        host: 'smtp.example.test',
        port: 1587,
        user: 'smtp-user',
        password: 'smtp-password',
      })
      expect(JSON.stringify(connectionSettings())).not.toContain('smtp-password')
      expect(() =>
        saveSmtp({
          host: 'other.example.test',
          port: 465,
          security: 'tls',
          user: 'smtp-user',
          useMailCredentials: false,
        }),
      ).toThrow(/password/)
      saveSmtp({ host: 'smtp.example.test', port: 465, security: 'tls', user: '', useMailCredentials: true })
      saveCredentials(account.id, { ...credentials(), mail: { ...mail, password: 'new-mail-password' } })
      expect(smtpCredentials().password).toBe('new-mail-password')
    }))
})
