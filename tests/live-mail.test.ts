import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { authDb } from '../server/lib/accounts'
import { removeMailAccount } from '../server/lib/mail-account-settings'
import { db } from '../server/lib/db'
import { startLiveMail, stopLiveMail, liveMailStatus, startAccountLive } from '../server/lib/live-mail'

const network = vi.hoisted(() => ({ accounts: [] as { id: string }[], make: vi.fn() }))
vi.mock('../server/lib/accounts', async original => ({
  ...(await original<typeof import('../server/lib/accounts')>()),
  listAccounts: async () => network.accounts,
}))
vi.mock('../server/lib/mail', () => ({
  imapClient: network.make,
  syncMail: vi.fn().mockResolvedValue({ processed: 0 }),
}))

class LiveClient extends EventEmitter {
  usable = false
  idling = true
  capabilities = new Set(['IDLE'])
  mailboxOpen = vi.fn().mockResolvedValue(undefined)
  async connect() {
    this.usable = true
  }
  async idle() {
    await new Promise<void>(resolve => this.once('close', resolve))
  }
  close() {
    this.usable = false
    this.emit('close')
  }
  async logout() {
    this.close()
  }
}

afterEach(async () => {
  await stopLiveMail()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('IMAP listener lifecycle', () => {
  it.each(['user', 'service'])('stops a removed %s watcher without further status writes', async kind => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const account = await createTestAccount({
      host: 'mail.example.test',
      port: 993,
      user: `removed-${kind}@example.test`,
      password: 'fixture',
    })
    network.accounts = [account]
    const client = new LiveClient()
    network.make.mockReset().mockResolvedValue(client)
    await startLiveMail()
    await vi.waitFor(() => expect(client.mailboxOpen).toHaveBeenCalled())
    const log = vi.spyOn(console, 'error')
    if (kind === 'user') {
      await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
      network.accounts = []
      await vi.advanceTimersByTimeAsync(30000)
    } else {
      await account.run(async () => await removeMailAccount(await testMailAccountId()))
    }
    await vi.waitFor(() => expect(client.usable).toBe(false))
    client.emit('exists')
    await stopLiveMail()
    expect(log).not.toHaveBeenCalled()
  })

  it('keeps a non-IDLE service polling across scans without reconnecting', async () => {
    const account = await createTestAccount({
      host: 'mail.example.test',
      port: 993,
      user: 'poll@example.test',
      password: 'fixture',
    })
    network.accounts = [account]
    const client = new LiveClient()
    client.capabilities.clear()
    const logout = vi.spyOn(client, 'logout')
    network.make.mockReset().mockResolvedValue(client)
    await startLiveMail()
    await vi.waitFor(() => expect(logout).toHaveBeenCalled())
    await vi.waitFor(async () =>
      expect(
        await account.run(() => db().prepare("SELECT 1 FROM leases WHERE name LIKE 'imap:live:%'").get()),
      ).toBeNull(),
    )
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 120000)
    await startAccountLive(account.id)
    expect(await account.run(liveMailStatus)).toMatchObject({ state: 'polling', connected: false })
    expect(network.make).toHaveBeenCalledTimes(1)
    await account.run(async () => await removeMailAccount(await testMailAccountId()))
    expect((await account.run(liveMailStatus)).folders).toEqual([])
  })

  it('drains a listener and its status writes before shutdown, including after a transient persistence error', async () => {
    const account = await createTestAccount({
      host: 'mail.example.test',
      port: 993,
      user: 'live-lifecycle@example.test',
      password: 'fixture',
    })
    network.accounts = [account]
    const client = new LiveClient()
    network.make.mockReset().mockResolvedValue(client)
    await startLiveMail()
    await vi.waitFor(() => expect(client.mailboxOpen).toHaveBeenCalledWith('INBOX', { readOnly: true }))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const prepare = db().prepare.bind(db())
    let fail = true
    vi.spyOn(db(), 'prepare').mockImplementation(sql => {
      const statement = prepare(sql)
      if (fail && sql.includes('INSERT INTO connection_state')) {
        fail = false
        vi.spyOn(statement, 'run').mockRejectedValueOnce(new Error('Transient status write'))
      }
      return statement
    })
    client.emit('exists')
    await vi.waitFor(() => expect(log).toHaveBeenCalled())
    await stopLiveMail()
    await withAccount(account.id, async () => {
      expect(await db().prepare('SELECT state FROM connection_state WHERE folder=?').get('INBOX')).toEqual({
        state: 'disconnected',
      })
      expect(await db().prepare("SELECT 1 FROM leases WHERE name LIKE 'imap:live:%'").get()).toBeNull()
    })
  })
})
