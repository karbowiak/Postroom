import { z } from 'zod'
import { createError } from 'h3'
import { currentAccount } from './accounts'
import { currentMailAccount, mailCredentials, updateMailAccount } from './mail-accounts'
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
import { davCredentials, groupwareConnection } from './groupware-config'
import { publishEvent } from './events'
import { connectedAccountFor } from './connected-account-store'
import { db, transaction, safeError } from './db'
import { providerUrl, assertServerHost } from './outbound-servers'
import { mailPreferences } from './mail-preferences'
import type { DavConnection, GroupwareConnection } from '../../shared/connections'
const davSchema = z.object({
  url: z.string().url().max(2048),
  user: z.string().trim().min(1).max(254),
  password: z.string().max(1024).optional(),
})
export const groupwareSchema = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('nextcloud'), nextcloud: davSchema }),
  z
    .object({ provider: z.literal('generic'), caldav: davSchema.nullable(), carddav: davSchema.nullable() })
    .refine(input => input.caldav || input.carddav, 'Enable CalDAV or CardDAV.'),
])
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
function summary(value: DavConnection | null) {
  return value ? { url: value.url, user: value.user, hasPassword: !!value.password } : null
}
export async function groupwareSettings() {
  const saved = await groupwareConnection()
  return {
    accounts: await groupwareAccountSummaries(),
    provider: saved?.provider || 'generic',
    configured: !!saved,
    user: (await currentAccount())!.email,
    nextcloud: summary(saved?.provider === 'nextcloud' ? saved.nextcloud : null),
    caldav: summary(saved?.provider === 'generic' ? saved.caldav : null),
    carddav: summary(saved?.provider === 'generic' ? saved.carddav : null),
    features: {
      trash: saved?.provider === 'nextcloud',
      sharing: saved?.provider === 'nextcloud',
      publishing: saved?.provider === 'nextcloud',
    },
  }
}
function resolveDav(input: z.infer<typeof davSchema>, prior: DavConnection | null): DavConnection {
  const url = providerUrl(input.url).href.replace(/\/$/, '')
  const password =
    input.password ||
    (prior?.url.replace(/\/$/, '') === url && prior.user === input.user ? prior.password : '')
  if (!password) {
    throw createError({ statusCode: 400, message: 'Enter a password for this server and username.' })
  }
  return { url, user: input.user, password }
}
/** The legacy single-connection form, resolved against the saved accounts (blank password keeps it). */
export async function resolveGroupware(input: z.infer<typeof groupwareSchema>): Promise<GroupwareConnection> {
  const prior = await groupwareConnection()
  if (input.provider === 'nextcloud') {
    return {
      provider: 'nextcloud',
      nextcloud: resolveDav(input.nextcloud, prior?.provider === 'nextcloud' ? prior.nextcloud : null),
    }
  }
  const saved = prior?.provider === 'generic' ? prior : null
  return {
    provider: 'generic',
    caldav: input.caldav ? resolveDav(input.caldav, saved?.caldav || null) : null,
    carddav: input.carddav ? resolveDav(input.carddav, saved?.carddav || null) : null,
  }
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
    .all<{ id: number | null; kind: 'calendar' | 'contacts'; n: number }>()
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
  return { dav, result: await testGroupware(asConnection(account)) }
}
export async function saveGroupwareAccount(input: AccountInput, target: 'create' | number) {
  const { dav } = await testGroupwareAccount(input, target === 'create' ? undefined : target)
  const label = input.label || kindLabels[input.kind]
  const account =
    target !== 'create'
      ? await updateGroupwareAccount(await getGroupwareAccount(target), {
          label,
          url: dav.url,
          user: dav.user,
          password: dav.password,
          syncMinutes: input.syncMinutes,
        })
      : await createGroupwareAccount({ kind: input.kind, label, ...dav, syncMinutes: input.syncMinutes })
  if (target === 'create') {
    const parent = await connectedAccountFor(
      input.connectedAccountId,
      input.provider || input.kind,
      input.label,
    )
    await db()
      .prepare('UPDATE groupware_accounts SET connected_account_id=? WHERE id=?')
      .run(parent, account.id)
  }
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

/**
 * Makes the accounts match a single legacy connection: Nextcloud, or CalDAV and/or CardDAV. Accounts
 * whose server or login differ are replaced, which removes their collections. Used by the startup
 * migration from encrypted credentials, and by tests written against the single-connection model.
 */
export async function saveGroupware(connection: GroupwareConnection | null) {
  const desired: { kind: GroupwareAccount['kind']; dav: DavConnection }[] = !connection
    ? []
    : connection.provider === 'nextcloud'
      ? [{ kind: 'nextcloud', dav: connection.nextcloud }]
      : [
          ...(connection.caldav ? [{ kind: 'caldav' as const, dav: connection.caldav }] : []),
          ...(connection.carddav ? [{ kind: 'carddav' as const, dav: connection.carddav }] : []),
        ]
  await transaction(async () => {
    for (const account of await listGroupwareAccounts()) {
      const wanted = desired.find(
        item => item.kind === account.kind && item.dav.url === account.url && item.dav.user === account.user,
      )
      if (!wanted) {
        await deleteGroupwareAccount(account.id)
      } else if (wanted.dav.password !== account.password) {
        await updateGroupwareAccount(account, { ...account, password: wanted.dav.password })
      }
    }
    const kept = await listGroupwareAccounts()
    for (const item of desired) {
      if (
        !kept.some(
          account =>
            account.kind === item.kind && account.url === item.dav.url && account.user === item.dav.user,
        )
      ) {
        await createGroupwareAccount({
          kind: item.kind,
          label: kindLabels[item.kind],
          ...item.dav,
          syncMinutes: null,
        })
      }
    }
  })
  clearDavCache()
  await publishEvent('settings', { section: 'groupware' })
  await publishEvent('sync', { source: 'groupware', state: 'success' })
  return await groupwareSettings()
}
export async function saveSmtp(input: z.infer<typeof smtpSchema>) {
  const account = await currentMailAccount()
  if (!account) throw createError({ statusCode: 409, message: 'Connect a mailbox first.' })
  const host = assertServerHost(input.host)
  const prior = account.smtp
  const password = input.useMailCredentials
    ? ''
    : input.password || (prior?.host === host && prior.user === input.user ? prior.password : '')
  if (!input.useMailCredentials && (!input.user || !password)) {
    throw createError({ statusCode: 400, message: 'Enter an SMTP username and password.' })
  }
  await updateMailAccount(account, { smtp: { ...input, host, password } })
  await publishEvent('settings', { section: 'mail' })
  return await connectionSettings()
}
