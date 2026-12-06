import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestAccount } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { saveSmtp } from '../server/lib/connections'
import { smtpTransport } from '../server/lib/mail-compose'
import { mailClient } from '../server/lib/mail'
const sockets = vi.hoisted(() => ({ imap: vi.fn(), smtp: vi.fn(), addresses: vi.fn() }))
vi.mock('imapflow', () => ({
  ImapFlow: class {
    constructor(options: unknown) {
      sockets.imap(options)
    }
    on() {}
  },
}))
vi.mock('nodemailer', () => ({ default: { createTransport: sockets.smtp } }))
vi.mock('../server/lib/outbound-servers', async original => ({
  ...(await original<typeof import('../server/lib/outbound-servers')>()),
  resolvedServerAddresses: sockets.addresses,
}))
const mail = {
  host: 'mail.example.test',
  port: 993,
  user: 'transport@example.test',
  password: 'fixture-password',
}
const account = await createTestAccount(mail)
beforeEach(() => {
  sockets.imap.mockClear()
  sockets.smtp.mockClear()
  sockets.addresses.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
})
describe('Encrypted mail transports', () => {
  it('uses verified TLS or requires an IMAP STARTTLS upgrade', () => {
    mailClient(mail)
    expect(sockets.imap.mock.calls[0]![0]).toMatchObject({
      secure: true,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', lookup: expect.any(Function) },
    })
    mailClient({ ...mail, port: 143, security: 'starttls' })
    expect(sockets.imap.mock.calls[1]![0]).toMatchObject({ secure: false, doSTARTTLS: true })
  })
  it('pins checked SMTP addresses while verifying the original hostname and requiring STARTTLS', async () =>
    await withAccount(account.id, async () => {
      await saveSmtp({
        host: 'smtp.example.test',
        port: 1587,
        security: 'starttls',
        user: '',
        useMailCredentials: true,
      })
      await smtpTransport()
      expect(sockets.addresses).toHaveBeenCalledWith('smtp.example.test')
      expect(sockets.smtp.mock.calls[0]![0]).toMatchObject({
        host: '93.184.216.34',
        port: 1587,
        secure: false,
        requireTLS: true,
        tls: { servername: 'smtp.example.test', rejectUnauthorized: true },
        auth: { user: mail.user, pass: mail.password },
      })
    }))
  it('does not create an SMTP connection when DNS resolves to a forbidden address', async () =>
    await withAccount(account.id, async () => {
      sockets.addresses.mockRejectedValueOnce(new Error('Private address'))
      await expect(smtpTransport()).rejects.toThrow(/Private/)
      expect(sockets.smtp).not.toHaveBeenCalled()
    }))
})
