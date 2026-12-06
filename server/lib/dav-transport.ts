import { createError } from 'h3'
import { davCredentials, groupwareConnection, requireNextcloud, scopedDavUrl } from './groupware-config'
import { providerFetch } from './outbound-servers'
import { davClient } from './dav'
import { davCollection, davObject, guardDav, type DavKind } from './dav-write'
import { inAccountScope, inCollectionScope, inObjectScope } from './groupware-accounts'
export type DavTarget = {
  /** For endpoints when several groupware accounts fit; collections and objects imply their account. */
  accountId?: number
  collectionId?: number
  objectId?: number
  endpoint?: 'home' | 'principal' | 'principals' | 'inbox' | 'outbox' | 'trash'
  relativePath?: string
}
async function serviceCredentials(kind: DavKind = 'calendar') {
  const cloud = await davCredentials(kind === 'calendar' ? 'caldav' : 'carddav')
  if (!cloud) {
    throw createError({ statusCode: 409, message: 'Connect this service in Settings → Groupware first.' })
  }
  return cloud
}
async function serviceUrl(url: string, base: string) {
  return (await groupwareConnection())?.provider === 'nextcloud'
    ? nextcloudDavUrl(url, base)
    : scopedDavUrl(url, base)
}
export function nextcloudDavUrl(url: string, base: string) {
  const target = new URL(url, base)
  const root = new URL('remote.php/dav/', base.replace(/\/?$/, '/'))
  if (
    target.origin !== root.origin ||
    !target.pathname.startsWith(root.pathname) ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  ) {
    throw createError({
      statusCode: 400,
      message: 'DAV targets must belong to the configured Nextcloud DAV service.',
    })
  }
  return target.href
}
async function account(kind: DavKind) {
  const cloud = await serviceCredentials(kind)
  const client = await davClient(kind === 'calendar' ? 'caldav' : 'carddav')
  const discovered = await client.createAccount({
    account: {
      accountType: kind === 'calendar' ? 'caldav' : 'carddav',
      serverUrl: cloud.url,
      credentials: { username: cloud.user, password: cloud.password },
    },
  })
  return { cloud, discovered, client }
}
function href(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(href).find(Boolean)
  if (!value || typeof value !== 'object') return undefined
  const node = value as Record<string, unknown>
  return href(node.href ?? node._text ?? node._cdata)
}
async function advertisedEndpoint(
  client: Awaited<ReturnType<typeof davClient>>,
  principal: string,
  name: string,
) {
  const properties: Record<string, [string, string]> = {
    principals: ['d:principal-collection-set', 'principalCollectionSet'],
    inbox: ['c:schedule-inbox-URL', 'scheduleInboxURL'],
    outbox: ['c:schedule-outbox-URL', 'scheduleOutboxURL'],
  }
  const property = properties[name]
  if (!property) throw createError({ statusCode: 409, message: 'This endpoint requires Nextcloud.' })
  const rows = await client.propfind({ url: principal, props: { [property[0]!]: {} }, depth: '0' })
  const value: unknown = rows.find(row => row.ok)?.props?.[property[1]!]
  const target = href(value)
  if (!target) {
    throw createError({ statusCode: 409, message: 'The provider did not advertise this DAV endpoint.' })
  }
  return new URL(target, principal).href
}
async function endpoint(kind: DavKind, name: NonNullable<DavTarget['endpoint']>) {
  if (name === 'trash') await requireNextcloud()
  const { cloud, discovered, client } = await account(kind)
  if (name === 'home' && discovered.homeUrl) return await serviceUrl(discovered.homeUrl, cloud.url)
  if (name === 'home') {
    throw createError({ statusCode: 409, message: 'The provider did not advertise a home URL.' })
  }
  if (!discovered.principalUrl) {
    throw createError({ statusCode: 409, message: 'The provider did not advertise a principal URL.' })
  }
  const principal = await serviceUrl(discovered.principalUrl, cloud.url)
  if (name === 'principal') return principal
  if (kind !== 'calendar' && name !== 'principals') {
    throw createError({ statusCode: 400, message: 'This endpoint is only available for calendars.' })
  }
  if ((await groupwareConnection())?.provider === 'generic') {
    return await serviceUrl(await advertisedEndpoint(client, principal, name), cloud.url)
  }
  const user = new URL(principal).pathname.split('/').filter(Boolean).at(-1)!
  const root = new URL('remote.php/dav/', cloud.url.replace(/\/?$/, '/'))
  if (name === 'principals') return new URL('principals/', root).href
  const tail = `calendars/${user}/${name === 'trash' ? 'trashbin' : name}/`
  if (kind !== 'calendar') {
    throw createError({ statusCode: 400, message: 'This endpoint is only available for calendars.' })
  }
  return new URL(tail, root).href
}
export async function davTarget(kind: DavKind, target: DavTarget) {
  if ([target.collectionId, target.objectId, target.endpoint].filter(Boolean).length !== 1) {
    throw createError({
      statusCode: 400,
      message: 'Choose exactly one target: collectionId, objectId or endpoint.',
    })
  }
  const base = target.collectionId
    ? (await davCollection(target.collectionId, kind)).url
    : target.objectId
      ? (await davObject(target.objectId, kind)).url
      : await endpoint(kind, target.endpoint!)
  const cloud = await serviceCredentials(kind)
  const url = await serviceUrl(base, cloud.url)
  if (!target.relativePath) return url
  if (
    target.objectId ||
    /[\\?#]/.test(target.relativePath) ||
    target.relativePath.split('/').some(part => !part || part === '.' || part === '..') ||
    /%(?:2e|2f|5c)/i.test(target.relativePath)
  ) {
    throw createError({
      statusCode: 400,
      message: 'Use a plain relative DAV child path without traversal, escapes or query strings.',
    })
  }
  const child = new URL(
    target.relativePath.split('/').map(encodeURIComponent).join('/'),
    url.replace(/\/?$/, '/'),
  ).href
  return await serviceUrl(child, cloud.url)
}
async function responseText(response: Response) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > 2000000) {
        throw createError({
          statusCode: 413,
          message: 'DAV response exceeds 2 MB. Request fewer properties or a narrower report.',
        })
      }
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).toString('utf8')
}
export async function davRequest(
  url: string,
  method: string,
  body = '',
  headers: Record<string, string> = {},
  kind: DavKind = 'calendar',
) {
  const cloud = await serviceCredentials(kind)
  await serviceUrl(url, cloud.url)
  if (/<!DOCTYPE|<!ENTITY/i.test(body)) {
    throw createError({ statusCode: 400, message: 'DTD and entity declarations are not accepted.' })
  }
  return await guardDav(async () => {
    const response = await providerFetch(cloud.url)(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
      headers: {
        Authorization: `Basic ${Buffer.from(`${cloud.user}:${cloud.password}`).toString('base64')}`,
        'Content-Type': 'application/xml; charset=utf-8',
        ...headers,
      },
      body: body || undefined,
    })
    const data = await responseText(response)
    if (!response.ok) {
      throw createError({
        statusCode: response.status === 412 ? 409 : response.status,
        message: `Groupware DAV rejected ${method} (HTTP ${response.status}).`,
      })
    }
    return {
      status: response.status,
      contentType: response.headers.get('content-type'),
      etag: response.headers.get('etag'),
      allow: response.headers.get('allow'),
      dav: response.headers.get('dav'),
      lockToken: response.headers.get('lock-token'),
      data,
    }
  })
}
/** Runs against the account that owns the target collection or object, or the one chosen for an endpoint. */
export function inTargetScope<T>(kind: DavKind, target: DavTarget, work: () => Promise<T>) {
  if (target.collectionId) return inCollectionScope(target.collectionId, work)
  if (target.objectId) return inObjectScope(target.objectId, work)
  return inAccountScope(target.accountId, target.endpoint === 'trash' ? 'nextcloud' : kind, work)
}
