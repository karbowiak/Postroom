import { createError } from 'h3'
import { credentials, digest, type Credentials } from './accounts'
import { providerUrl } from './outbound-servers'
import type { GroupwareConnection } from '../../shared/connections'
export type DavService = 'caldav' | 'carddav'
export async function groupwareConnection(saved?: Credentials): Promise<GroupwareConnection | null> {
  saved ??= await credentials()
  if (saved.groupware !== undefined) return saved.groupware
  return saved.nextcloud ? { provider: 'nextcloud', nextcloud: saved.nextcloud } : null
}
export async function davCredentials(kind: DavService, connection?: GroupwareConnection | null) {
  if (connection === undefined) connection = await groupwareConnection()
  return connection?.provider === 'nextcloud' ? connection.nextcloud : connection?.[kind] || null
}
export async function groupwareFingerprint() {
  return digest(JSON.stringify(await groupwareConnection()))
}
export async function assertGroupwareCurrent(fingerprint: string) {
  if (fingerprint !== (await groupwareFingerprint())) {
    throw createError({
      statusCode: 409,
      message: 'Groupware connection changed. Refresh before continuing.',
    })
  }
}
export async function requireNextcloud() {
  if ((await groupwareConnection())?.provider !== 'nextcloud') {
    throw createError({ statusCode: 409, message: 'This feature requires a Nextcloud groupware connection.' })
  }
}
export function scopedDavUrl(value: string, base: string) {
  const root = providerUrl(base)
  const target = new URL(value, root)
  if (target.origin !== root.origin || target.username || target.password || target.search || target.hash) {
    throw createError({ statusCode: 400, message: 'DAV targets must belong to the configured service.' })
  }
  return target.href
}
