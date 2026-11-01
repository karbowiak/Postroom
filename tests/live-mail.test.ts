import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerAccount } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import { startLiveMail, stopLiveMail } from '../server/lib/live-mail'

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
  vi.restoreAllMocks()
})

describe('IMAP listener lifecycle', () => {
  it('drains a listener and its status writes before shutdown, including after a transient persistence error', async () => {
    const account = await registerAccount({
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
