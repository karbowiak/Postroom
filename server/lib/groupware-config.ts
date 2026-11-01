import { createError } from 'h3'
import { digest } from './accounts'
import { providerUrl } from './outbound-servers'
import {
  accountFingerprint,
  asConnection,
  listGroupwareAccounts,
  scopedGroupwareAccount,
} from './groupware-accounts'
import type { GroupwareConnection } from '../../shared/connections'
export type DavService = 'caldav' | 'carddav'
/**
 * The connection DAV helpers use: the scoped groupware account. Outside a scope (single-account
 * setups, status) it is the first Nextcloud, else the first CalDAV and CardDAV accounts together.
 */
export async function groupwareConnection(): Promise<GroupwareConnection | null> {
  const scoped = scopedGroupwareAccount()
  if (scoped) return asConnection(scoped)
  const accounts = await listGroupwareAccounts()
  const nextcloud = accounts.find(account => account.kind === 'nextcloud')
  if (nextcloud) return asConnection(nextcloud)
  const caldav = accounts.find(account => account.kind === 'caldav')
  const carddav = accounts.find(account => account.kind === 'carddav')
  if (!caldav && !carddav) return null
  const dav = (account?: typeof caldav) =>
    account ? { url: account.url, user: account.user, password: account.password } : null
  return { provider: 'generic', caldav: dav(caldav), carddav: dav(carddav) }
}
export async function davCredentials(kind: DavService, connection?: GroupwareConnection | null) {
  if (connection === undefined) connection = await groupwareConnection()
  return connection?.provider === 'nextcloud' ? connection.nextcloud : connection?.[kind] || null
}
/** Detects the account being edited or removed while a DAV operation is in flight. */
export async function groupwareFingerprint() {
  const scoped = scopedGroupwareAccount()
  if (scoped) return await accountFingerprint(scoped.id)
  const accounts = await listGroupwareAccounts()
  return digest(JSON.stringify(await Promise.all(accounts.map(account => accountFingerprint(account.id)))))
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
