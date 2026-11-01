import { z } from 'zod'
import { createError } from 'h3'
import { credentials, currentAccount, saveCredentials } from './accounts'
import { clearDavCache, davClient } from './dav'
import { davCredentials, groupwareConnection } from './groupware-config'
import { publishEvent } from './events'
import { db, transaction, safeError } from './db'
import { providerUrl, assertServerHost } from './outbound-servers'
import { mailPreferences } from './mail-preferences'
import type { DavConnection, GroupwareConnection } from '../../shared/connections'
import { clearGroupwareDefault } from './groupware-preferences'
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
export async function smtpCredentials() {
  const saved = await credentials()
  const port = (await mailPreferences()).smtpPort
  const smtp = saved.smtp || {
    ...saved.mail,
    port,
    security: port === 465 ? ('tls' as const) : ('starttls' as const),
    useMailCredentials: true,
  }
  return smtp.useMailCredentials ? { ...smtp, user: saved.mail.user, password: saved.mail.password } : smtp
}
export async function connectionSettings() {
  const saved = await credentials()
  const smtp = await smtpCredentials()
  return {
    mail: {
      host: saved.mail.host,
      port: saved.mail.port,
      security: saved.mail.security || 'tls',
      user: saved.mail.user,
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
export async function saveGroupware(connection: GroupwareConnection | null) {
  const saved = await credentials()
  const prior = await groupwareConnection(saved)
  await transaction(async () => {
    for (const [kind, service] of [
      ['calendar', 'caldav'],
      ['contacts', 'carddav'],
    ] as const) {
      const old = await davCredentials(service, prior)
      const next = await davCredentials(service, connection)
      if (prior?.provider !== connection?.provider || old?.url !== next?.url || old?.user !== next?.user) {
        await db().prepare('DELETE FROM dav_collections WHERE kind=?').run(kind)
        await clearGroupwareDefault(kind)
      }
    }
    await saveCredentials((await currentAccount())!.id, { ...saved, nextcloud: null, groupware: connection })
  })
  clearDavCache()
  await publishEvent('settings', { section: 'groupware' })
  await publishEvent('sync', { source: 'groupware', state: 'success' })
  return await groupwareSettings()
}
export async function saveSmtp(input: z.infer<typeof smtpSchema>) {
  const saved = await credentials()
  const host = assertServerHost(input.host)
  const prior = saved.smtp
  const password = input.useMailCredentials
    ? ''
    : input.password || (prior?.host === host && prior.user === input.user ? prior.password : '')
  if (!input.useMailCredentials && (!input.user || !password)) {
    throw createError({ statusCode: 400, message: 'Enter an SMTP username and password.' })
  }
  await saveCredentials((await currentAccount())!.id, { ...saved, smtp: { ...input, host, password } })
  await publishEvent('settings', { section: 'mail' })
  return await connectionSettings()
}
