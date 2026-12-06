import { createError } from 'h3'
import { z } from 'zod'
import { validateMailFolders } from './mail-preferences'
import { verifyMailLogin } from './mail'
import {
  createMailAccount,
  deleteMailAccount,
  getMailAccount,
  listMailAccounts,
  replaceMailAccount,
  updateMailAccount,
  withMailAccount,
  type MailAccount,
} from './mail-accounts'
import { parseMailServer, serverHost } from './server-identity'
import { databaseAccountId } from './postgres'
import { startAccountLive, stopAccountLive } from './live-mail'
import { queueAccountJob } from './background-jobs'
import { publishEvent } from './events'
import { connectionSettings, resolveSmtp, smtpSchema } from './connections'
import { db, transaction } from './db'
import type { MailServiceSummary } from '../../shared/connected-accounts'

/** What the settings page shows of a mail account, with its outgoing server: never its passwords. */
export async function mailAccountSummary(
  account: MailAccount,
  isDefault = false,
): Promise<MailServiceSummary> {
  return {
    isDefault,
    folders: Object.fromEntries(Object.entries(account.folders).filter(([, path]) => !!path)) as Record<
      string,
      string
    >,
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
  // Listed in order, so the first is the default for new mail.
  return await Promise.all(
    (await listMailAccounts()).map(async (account, index) => await mailAccountSummary(account, index === 0)),
  )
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
  /** Chosen special folders; a role left out follows the server's special-use flags. */
  folders: z
    .partialRecord(z.enum(['archive', 'trash', 'junk', 'sent', 'drafts']), z.string().max(512))
    .optional(),
  /** The connected account this mailbox belongs to; a new one is made when left out. */
  connectedAccountId: z.number().int().positive().optional(),
  provider: z.enum(['imap', 'icloud', 'fastmail', 'yahoo', 'gmail']).default('imap'),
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
export async function startSavedMailAccount() {
  await publishEvent('settings', { section: 'mail' })
  await startAccountLive(userId())
  await queueAccountJob('mail:sync', { id: userId() })
}

/** Adds a mail account once its server accepts the login; it syncs straight away. */
export async function prepareMailAccount(input: MailAccountInput) {
  if (!input.password) throw createError({ statusCode: 400, message: 'Enter the mailbox password.' })
  if (input.folders) await validateMailFolders(undefined, input.folders)
  const server = await verified(input, input.password)
  return {
    label: input.label,
    email: input.email || (input.user.includes('@') ? input.user : ''),
    ...server,
    user: input.user,
    password: input.password,
    folders: input.folders,
    provider: input.provider,
    connectedAccountId: input.connectedAccountId,
    smtp: input.smtp && resolveSmtp(input.smtp),
  }
}
export async function addMailAccount(input: MailAccountInput) {
  const account = await createMailAccount(await prepareMailAccount(input))
  await startSavedMailAccount()
  return await mailAccountSummary(account)
}
/** Saves changes; a changed server, login or password is checked with the server first. */
export async function editMailAccount(id: number, input: MailAccountInput) {
  const account = await getMailAccount(id)
  const password = input.password || account.password
  const server = parseMailServer(input.server, input.port, input.security)
  const replaced =
    serverHost(server.host) !== account.host || server.port !== account.port || input.user !== account.user
  if (replaced && !input.password) {
    throw createError({
      statusCode: 400,
      message: 'Enter the mailbox password for the new server, port or username.',
    })
  }
  const moved = replaced || (server.security || 'tls') !== account.security || password !== account.password
  const connection = moved
    ? await verified(input, password)
    : { host: account.host, port: account.port, security: account.security }
  const saved = await transaction(async () => {
    const current = await getMailAccount(id, true)
    if (
      current.host !== account.host ||
      current.port !== account.port ||
      current.security !== account.security ||
      current.user !== account.user ||
      current.password !== account.password
    ) {
      throw createError({
        statusCode: 409,
        message: 'The mailbox login changed during verification. Reopen its settings.',
      })
    }
    const smtp = input.smtp && resolveSmtp(input.smtp, current.smtp)
    if (replaced) {
      return await replaceMailAccount(current, {
        ...connection,
        label: input.label,
        email: input.email,
        user: input.user,
        password,
        smtp: smtp ?? current.smtp,
      })
    }
    if (input.folders) await validateMailFolders(id, input.folders)
    return await updateMailAccount(current, {
      label: input.label,
      email: input.email,
      ...(moved ? { ...connection, user: input.user, password } : {}),
      folders: input.folders,
      smtp,
    })
  })
  if (moved) {
    await stopAccountLive(userId(), id)
    await startSavedMailAccount()
  } else {
    await publishEvent('settings', { section: 'mail' })
  }
  return await mailAccountSummary(saved)
}
/** Removes the account and the mail Postroom cached for it; the server keeps everything. */
export async function removeMailAccount(id: number) {
  await getMailAccount(id)
  await deleteMailAccount(id)
  await stopAccountLive(userId(), id)
  await publishEvent('settings', { section: 'mail' })
}
/** The default account for new mail is the first; this moves the given one to the front. */
export async function makeDefaultMailAccount(id: number) {
  await getMailAccount(id)
  const order = (await listMailAccounts()).map(account => account.id).filter(other => other !== id)
  for (const [position, accountId] of [id, ...order].entries()) {
    await db().prepare('UPDATE mail_accounts SET position=? WHERE id=?').run(position, accountId)
  }
  await publishEvent('settings', { section: 'mail' })
}
