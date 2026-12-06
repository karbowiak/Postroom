import { describe, expect, it, vi } from 'vitest'
import { createTestAccount } from './helpers/accounts'
import { accountJobs } from '../server/lib/background-jobs'
import { syncMailServices } from '../server/lib/mail'
import { createGroupwareAccount, listGroupwareAccounts, syncDue } from '../server/lib/groupware-accounts'
import { reservedTestHost, reservedTestUrl } from '../server/lib/reserved-hosts'

const network = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('imapflow', () => ({
  ImapFlow: vi.fn(() => {
    network.connect()
    throw new Error('No network in this test')
  }),
}))

describe('reserved test hosts', () => {
  it('match only the .invalid top-level domain', () => {
    expect(reservedTestHost('imap.example.invalid')).toBe(true)
    expect(reservedTestHost('Fixture.INVALID.')).toBe(true)
    expect(reservedTestUrl('https://dav.example.invalid/dav')).toBe(true)
    expect(reservedTestHost('mail.example.test')).toBe(false)
    expect(reservedTestHost('invalid.example.com')).toBe(false)
    expect(reservedTestHost('imap.fastmail.com')).toBe(false)
    expect(reservedTestUrl('not a url')).toBe(false)
  })

  it('never schedule sync or contact a fixture mail or DAV service', async () => {
    const fixture = await createTestAccount({
      host: 'imap.example.invalid',
      port: 993,
      user: 'fixture@example.invalid',
      password: 'fixture',
    })
    await fixture.run(async () => {
      await createGroupwareAccount({
        kind: 'caldav',
        label: 'Fixture calendars',
        url: 'https://calendar.example.invalid/dav',
        user: 'fixture',
        password: 'fixture',
        syncMinutes: 15,
      })
      // Never synced: a real service would be due at once.
      expect((await listGroupwareAccounts()).map(account => syncDue(account, 15))).toEqual([false])
      expect(await accountJobs['dav:sync'].due()).toBe(false)
      expect(await accountJobs['mail:sync'].due()).toBe(false)
      expect(await syncMailServices()).toEqual([])
      expect(network.connect).not.toHaveBeenCalled()
    })
  })

  it('leave real services due', async () => {
    const real = await createTestAccount({
      host: 'mail.example.test',
      port: 993,
      user: 'real@example.test',
      password: 'fixture',
    })
    await real.run(async () => {
      await createGroupwareAccount({
        kind: 'caldav',
        label: 'Calendars',
        url: 'https://calendar.example.test/dav',
        user: 'real',
        password: 'fixture',
        syncMinutes: 15,
      })
      expect(await accountJobs['dav:sync'].due()).toBe(true)
      expect(await accountJobs['mail:sync'].due()).toBe(true)
    })
  })
})
