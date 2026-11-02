import { createError } from 'h3'
import { z } from 'zod'
import { verifyMailLogin } from './mail'
import {
  createMailAccount,
  deleteMailAccount,
  getMailAccount,
  listMailAccounts,
  updateMailAccount,
  withMailAccount,
  type MailAccount,
} from './mail-accounts'
import { parseMailServer, serverHost } from './server-identity'
import { databaseAccountId } from './postgres'
import { startAccountLive } from './live-mail'
import { queueAccountJob } from './background-jobs'
import { publishEvent } from './events'
import { connectionSettings, saveSmtp, smtpSchema } from './connections'

/** What the settings page shows of a mail account, with its outgoing server: never its passwords. */
export async function mailAccountSummary(account: MailAccount) {
  return {
    smtp: (await withMailAccount(account, connectionSettings)).smtp,
    id: account.id,
    label: account.label,
    email: account.email,
    host: account.host,
    port: account.port,
    security: account.security,
    user: account.user,
    position: account.position,
  }
}
export async function mailAccountSummaries() {
  return await Promise.all((await listMailAccounts()).map(mailAccountSummary))
}

export const mailAccountSchema = z.object({
  label: z.string().trim().max(100).default(''),
  email: z.string().trim().max(320).default(''),
  server: z.string().trim().min(1).max(512),
  port: z.number().int().min(1).max(65535).optional(),
  security: z.enum(['tls', 'starttls']).optional(),
  user: z.string().trim().min(1).max(320),
  /** Required for a new account; when editing, leave it out to keep the saved one. */
  password: z.string().min(1).max(1024).optional(),
  /** The outgoing server; left out, a new account sends through its IMAP host with the same login. */
  smtp: smtpSchema.optional(),
})
type MailAccountInput = z.infer<typeof mailAccountSchema>

async function verified(input: MailAccountInput, password: string) {
  const server = parseMailServer(input.server, input.port, input.security)
  let valid = false
  try {
    valid = await verifyMailLogin(input.user, password, server)
  } catch {
    /* reported generically below */
  }
  if (!valid) throw createError({ statusCode: 400, message: 'The mail server did not accept this login.' })
  return { host: serverHost(server.host), port: server.port, security: server.security || ('tls' as const) }
}
const userId = () => databaseAccountId()!
async function started() {
  await publishEvent('settings', { section: 'mail' })
  await startAccountLive(userId())
  await queueAccountJob('mail:sync', { id: userId() })
}

/** Adds a mail account once its server accepts the login; it syncs straight away. */
export async function addMailAccount(input: MailAccountInput) {
  if (!input.password) throw createError({ statusCode: 400, message: 'Enter the mailbox password.' })
  const server = await verified(input, input.password)
  const account = await createMailAccount({
    label: input.label,
    email: input.email || (input.user.includes('@') ? input.user : ''),
    ...server,
    user: input.user,
    password: input.password,
  })
  if (input.smtp) await withMailAccount(account, async () => await saveSmtp(input.smtp!))
  await started()
  return await mailAccountSummary(account)
}
/** Saves changes; a changed server, login or password is checked with the server first. */
export async function editMailAccount(id: number, input: MailAccountInput) {
  const account = await getMailAccount(id)
  const password = input.password || account.password
  const server = parseMailServer(input.server, input.port, input.security)
  const moved =
    serverHost(server.host) !== account.host ||
    server.port !== account.port ||
    (server.security || 'tls') !== account.security ||
    input.user !== account.user ||
    password !== account.password
  const connection = moved
    ? await verified(input, password)
    : { host: account.host, port: account.port, security: account.security }
  const updated = await updateMailAccount(account, {
    label: input.label,
    email: input.email,
    ...connection,
    user: input.user,
    password,
  })
  if (input.smtp) await withMailAccount(updated, async () => await saveSmtp(input.smtp!))
  if (moved) await started()
  else await publishEvent('settings', { section: 'mail' })
  return await mailAccountSummary(await getMailAccount(id))
}
/** Removes the account and the mail Postroom cached for it; the server keeps everything. */
export async function removeMailAccount(id: number) {
  await getMailAccount(id)
  await deleteMailAccount(id)
  await startAccountLive(userId())
  await publishEvent('settings', { section: 'mail' })
}
