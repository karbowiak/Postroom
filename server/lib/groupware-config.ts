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
export async function davCredentials(kind: DavService, connection?: GroupwareConnection | null) {
  if (connection === undefined) {
    const scoped = scopedGroupwareAccount()
    connection = scoped ? asConnection(scoped) : null
  }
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
  if (scopedGroupwareAccount()?.kind !== 'nextcloud') {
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
