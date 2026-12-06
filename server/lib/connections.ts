import { z } from 'zod'
import { createError } from 'h3'
import { currentMailAccount, getMailAccount, mailCredentials, updateMailAccount } from './mail-accounts'
import {
  asConnection,
  createGroupwareAccount,
  deleteGroupwareAccount,
  getGroupwareAccount,
  listGroupwareAccounts,
  updateGroupwareAccount,
  type GroupwareAccount,
} from './groupware-accounts'
import { clearDavCache, davClient } from './dav'
import { davCredentials } from './groupware-config'
import { publishEvent } from './events'
import { db, safeError, transaction } from './db'
import { providerUrl, assertServerHost } from './outbound-servers'
import { mailPreferences } from './mail-preferences'
import type { DavConnection, GroupwareConnection, SmtpConnection } from '../../shared/connections'
export const smtpSchema = z.object({
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65535),
  security: z.enum(['tls', 'starttls']),
  useMailCredentials: z.boolean(),
  user: z.string().trim().max(254).default(''),
  password: z.string().max(1024).optional(),
})
/** The current mail account's outgoing server; by default its IMAP host and login. */
export async function smtpCredentials() {
  const mail = await mailCredentials()
  const port = (await mailPreferences()).smtpPort
  const smtp = (await currentMailAccount())?.smtp || {
    ...mail,
    port,
    security: port === 465 ? ('tls' as const) : ('starttls' as const),
    useMailCredentials: true,
  }
  return smtp.useMailCredentials ? { ...smtp, user: mail.user, password: mail.password } : smtp
}
export async function connectionSettings() {
  const mail = await mailCredentials()
  const smtp = await smtpCredentials()
  return {
    mail: {
      host: mail.host,
      port: mail.port,
      security: mail.security || 'tls',
      user: mail.user,
    },
    smtp: {
      host: smtp.host,
      port: smtp.port,
      security: smtp.security || 'tls',
      user: smtp.user,
      useMailCredentials: smtp.useMailCredentials,
      hasPassword: !!smtp.password,
    },
  }
}
function resolveDav(
  input: Pick<AccountInput, 'url' | 'user' | 'password'>,
  prior: DavConnection | null,
): DavConnection {
  const url = providerUrl(input.url).href.replace(/\/$/, '')
  const password =
    input.password ||
    (prior?.url.replace(/\/$/, '') === url && prior.user === input.user ? prior.password : '')
  if (!password) {
    throw createError({ statusCode: 400, message: 'Enter a password for this server and username.' })
  }
  return { url, user: input.user, password }
}
/** Lists what each service of a connection can reach, proving the login works. */
export async function testGroupware(connection: GroupwareConnection) {
  let results: number[]
  try {
    results = await Promise.all(
      (['caldav', 'carddav'] as const).map(async kind => {
        const saved = await davCredentials(kind, connection)
        if (!saved) return 0
        const client = await davClient(kind, saved)
        return (kind === 'caldav' ? await client.fetchCalendars() : await client.fetchAddressBooks()).length
      }),
    )
  } catch (error) {
    let message = error instanceof Error ? error.message : 'Connection failed.'
    for (const kind of ['caldav', 'carddav'] as const) {
      const password = (await davCredentials(kind, connection))?.password
      if (password) message = message.replaceAll(password, '[redacted]')
    }
    throw createError({ statusCode: 400, message: safeError(new Error(message)) })
  }
  return { calendars: results[0]!, addressBooks: results[1]! }
}

// ---- Groupware accounts -------------------------------------------------------------------------

export const groupwareAccountSchema = z.object({
  kind: z.enum(['nextcloud', 'caldav', 'carddav']),
  label: z.string().trim().max(80).default(''),
  url: z.string().url().max(2048),
  user: z.string().trim().min(1).max(254),
  password: z.string().max(1024).optional(),
  syncMinutes: z.number().int().min(0).max(1440).nullable().default(null),
  /** The connected account this belongs to; a new one is made when left out. */
  connectedAccountId: z.number().int().positive().optional(),
  provider: z.enum(['nextcloud', 'caldav', 'carddav', 'icloud', 'fastmail']).optional(),
})
type AccountInput = z.infer<typeof groupwareAccountSchema>
const kindLabels = { nextcloud: 'Nextcloud', caldav: 'CalDAV', carddav: 'CardDAV' } as const

/** Accounts for Settings, with what each provides; passwords never leave the server. */
export async function groupwareAccountSummaries() {
  const counts = await db()
    .prepare(
      'SELECT connection_id AS id,kind,count(*)::int AS n FROM dav_collections GROUP BY connection_id,kind',
    )
    .all<{ id: number; kind: 'calendar' | 'contacts'; n: number }>()
  return (await listGroupwareAccounts()).map(account => ({
    id: account.id,
    kind: account.kind,
    label: account.label || kindLabels[account.kind],
    url: account.url,
    user: account.user,
    syncMinutes: account.syncMinutes,
    syncedAt: account.syncedAt,
    error: account.error,
    calendars: counts.find(row => row.id === account.id && row.kind === 'calendar')?.n || 0,
    addressBooks: counts.find(row => row.id === account.id && row.kind === 'contacts')?.n || 0,
  }))
}
/** Checks an account form without saving; a blank password reuses the saved one for the same login. */
export async function testGroupwareAccount(input: AccountInput, existingId?: number) {
  const prior = existingId === undefined ? null : await getGroupwareAccount(existingId)
  if (prior && prior.kind !== input.kind) {
    throw createError({ statusCode: 400, message: 'The account type cannot change.' })
  }
  const dav = resolveDav(input, prior)
  const account = { ...(prior || { id: 0, syncMinutes: null }), kind: input.kind, ...dav } as GroupwareAccount
  return { prior, dav, result: await testGroupware(asConnection(account)) }
}
export async function saveGroupwareAccount(input: AccountInput, target: 'create' | number) {
  const { dav, prior } = await testGroupwareAccount(input, target === 'create' ? undefined : target)
  const fields = { ...input, ...dav, label: input.label || kindLabels[input.kind] }
  const account = prior ? await updateGroupwareAccount(prior, fields) : await createGroupwareAccount(fields)
  clearDavCache()
  await publishEvent('settings', { section: 'groupware' })
  return account
}
export async function removeGroupwareAccount(id: number) {
  if (!(await deleteGroupwareAccount(id))) {
    throw createError({ statusCode: 404, message: 'Groupware account not found.' })
  }
  clearDavCache()
  await publishEvent('settings', { section: 'groupware' })
  await publishEvent('sync', { source: 'groupware', state: 'success' })
}

export function resolveSmtp(input: z.infer<typeof smtpSchema>, prior?: SmtpConnection | null) {
  const host = assertServerHost(input.host)
  const password = input.useMailCredentials
    ? ''
    : input.password || (prior?.host === host && prior.user === input.user ? prior.password : '')
  if (!input.useMailCredentials && (!input.user || !password)) {
    throw createError({ statusCode: 400, message: 'Enter an SMTP username and password.' })
  }
  return { ...input, host, password }
}
export async function saveSmtp(input: z.infer<typeof smtpSchema>) {
  const account = await currentMailAccount()
  if (!account) throw createError({ statusCode: 409, message: 'Connect a mailbox first.' })
  await transaction(async () => {
    const current = await getMailAccount(account.id, true)
    await updateMailAccount(current, { smtp: resolveSmtp(input, current.smtp) })
  })
  await publishEvent('settings', { section: 'mail' })
  return await connectionSettings()
}
