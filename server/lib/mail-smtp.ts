import nodemailer from 'nodemailer'
import { smtpCredentials } from './connections'
import { resolvedServerAddresses } from './outbound-servers'

export async function smtpTransport() {
  const smtp = await smtpCredentials()
  const [address] = await resolvedServerAddresses(smtp.host)
  return nodemailer.createTransport({
    host: address!.address,
    port: smtp.port,
    secure: smtp.security !== 'starttls',
    requireTLS: smtp.security === 'starttls',
    auth: { user: smtp.user, pass: smtp.password },
    tls: { servername: smtp.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 60000,
    disableFileAccess: true,
    disableUrlAccess: true,
  })
}
export async function testSmtp() {
  const transport = await smtpTransport()
  try {
    await transport.verify()
    return { connected: true }
  } finally {
    transport.close()
  }
}
