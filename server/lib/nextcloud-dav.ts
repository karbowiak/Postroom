import { createError } from 'h3'
import ICAL from 'ical.js'
import { davCredentials, groupwareConnection, requireNextcloud, scopedDavUrl } from './groupware-config'
import { providerFetch } from './outbound-servers'
import { db } from './db'
import { davClient, syncDav } from './dav'
import {
  davCollection,
  davCreate,
  davDelete,
  davObject,
  guardDav,
  type DavKind,
  type DavObjectRow,
} from './dav-write'
import {
  accountForCollection,
  accountForObject,
  inAccountScope,
  inCollectionScope,
  inObjectScope,
} from './groupware-accounts'
export const xml = (value: string) =>
  value.replace(
    /[<>&"']/g,
    char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]!,
  )
export type DavTarget = {
  /** For endpoints when several groupware accounts fit; collections and objects imply their account. */
  accountId?: number
  collectionId?: number
  objectId?: number
  endpoint?: 'home' | 'principal' | 'principals' | 'inbox' | 'outbox' | 'trash'
  relativePath?: string
}
async function cloudCredentials(kind: DavKind = 'calendar') {
  const cloud = await davCredentials(kind === 'calendar' ? 'caldav' : 'carddav')
  if (!cloud) {
    throw createError({ statusCode: 409, message: 'Connect this service in Settings → Groupware first.' })
  }
  return cloud
}
async function serviceUrl(url: string, base: string) {
  return (await groupwareConnection())?.provider === 'nextcloud'
    ? sameDavOrigin(url, base)
    : scopedDavUrl(url, base)
}
export function sameDavOrigin(url: string, base: string) {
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
  const cloud = await cloudCredentials(kind)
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
  const cloud = await cloudCredentials(kind)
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
export async function nextcloudRequest(
  url: string,
  method: string,
  body = '',
  headers: Record<string, string> = {},
  kind: DavKind = 'calendar',
) {
  const cloud = await cloudCredentials(kind)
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
const propertyRequest = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="urn:ietf:params:xml:ns:carddav" xmlns:s="http://calendarserver.org/ns/"><d:prop><d:displayname/><d:resourcetype/><d:current-user-privilege-set/><d:supported-report-set/><d:sync-token/><d:owner/><c:supported-calendar-component-set/><c:calendar-timezone/><c:calendar-description/><c:schedule-inbox-URL/><c:schedule-outbox-URL/><c:calendar-user-address-set/><a:supported-address-data/><s:invite/></d:prop></d:propfind>`
async function davCapabilitiesInScope(kind: DavKind, collectionId?: number) {
  const url = await davTarget(kind, collectionId ? { collectionId } : { endpoint: 'home' })
  const [options, properties] = await Promise.all([
    nextcloudRequest(url, 'OPTIONS', '', {}, kind),
    nextcloudRequest(url, 'PROPFIND', propertyRequest, { Depth: '0' }, kind),
  ])
  const provider = (await groupwareConnection())?.provider
  return {
    kind,
    provider,
    features: {
      trash: provider === 'nextcloud',
      sharing: provider === 'nextcloud',
      publishing: provider === 'nextcloud',
    },
    methods: options.allow,
    extensions: options.dav,
    properties: properties.data,
    note: 'Actual server privileges and supported reports are authoritative. Missing properties can have per-property 404 statuses; shared/system collections may be read-only. Raw DAV read/write tools cover server extensions without arbitrary external URLs.',
  }
}
function assertFreeBusy(data: string) {
  const root = new ICAL.Component(ICAL.parse(data))
  const parts = root.getAllSubcomponents()
  const busy = root.getFirstSubcomponent('vfreebusy')
  if (
    root.name !== 'vcalendar' ||
    root.getFirstPropertyValue('method') !== 'REQUEST' ||
    !busy ||
    parts.filter(part => part.name === 'vfreebusy').length !== 1 ||
    parts.some(part => !['vfreebusy', 'vtimezone'].includes(part.name)) ||
    busy.getAllSubcomponents().length
  ) {
    throw createError({
      statusCode: 400,
      message:
        'FREEBUSY accepts only METHOD:REQUEST with one VFREEBUSY component; event/task invitations are forbidden.',
    })
  }
}
async function advancedDavReadInScope(
  kind: DavKind,
  input: DavTarget & {
    method: 'GET' | 'OPTIONS' | 'PROPFIND' | 'REPORT' | 'FREEBUSY'
    body: string
    depth: '0' | '1'
  },
) {
  if (input.method === 'FREEBUSY') {
    if (kind !== 'calendar' || input.endpoint !== 'outbox' || input.relativePath) {
      throw createError({
        statusCode: 400,
        message: 'Free/busy scheduling requires the calendar outbox endpoint.',
      })
    }
    assertFreeBusy(input.body)
    return await nextcloudRequest(
      await davTarget(kind, input),
      'POST',
      input.body,
      {
        'Content-Type': 'text/calendar; charset=utf-8',
      },
      kind,
    )
  }
  if (
    input.method === 'REPORT' &&
    !/<(?:[\w-]+:)?(?:calendar-query|calendar-multiget|addressbook-query|addressbook-multiget|free-busy-query|sync-collection|expand-property|principal-property-search|principal-search-property-set)\b/.test(
      input.body,
    )
  ) {
    throw createError({ statusCode: 400, message: 'Use a standard read-only DAV report.' })
  }
  return await nextcloudRequest(
    await davTarget(kind, input),
    input.method,
    input.body,
    { Depth: input.depth },
    kind,
  )
}
function writeHeaders(input: { method: string; etag?: string; lockToken?: string }) {
  const headers: Record<string, string> = {}
  if (input.etag) headers['If-Match'] = input.etag
  if (input.method === 'LOCK') {
    headers.Depth = '0'
    headers.Timeout = 'Second-300'
  }
  if (input.lockToken) {
    const token = input.lockToken.startsWith('<') ? input.lockToken : `<${input.lockToken}>`
    if (input.method === 'UNLOCK') headers['Lock-Token'] = token
    else headers.If = `(${token})`
  }
  return headers
}
async function advancedDavWriteInScope(
  kind: DavKind,
  input: DavTarget & {
    method: 'MKCALENDAR' | 'MKCOL' | 'PROPPATCH' | 'POST' | 'DELETE' | 'ACL' | 'LOCK' | 'UNLOCK'
    body: string
    etag?: string
    lockToken?: string
    confirmCollectionDelete: boolean
  },
) {
  if (input.method === 'POST' || input.method === 'ACL') await requireNextcloud()
  if (
    input.method === 'DELETE' &&
    !input.objectId &&
    (!input.collectionId || !input.confirmCollectionDelete || input.relativePath)
  ) {
    throw createError({
      statusCode: 400,
      message:
        'Collection deletion requires collectionId and confirmCollectionDelete=true; it deletes every contained item.',
    })
  }
  if (input.objectId) {
    const row = await davObject(input.objectId, kind)
    if (!row.etag || input.etag !== row.etag) {
      throw createError({ statusCode: 409, message: 'Read the object again and provide its current ETag.' })
    }
  }
  if (
    ['MKCOL', 'MKCALENDAR'].includes(input.method) &&
    (input.endpoint !== 'home' || !input.relativePath || input.relativePath.includes('/'))
  ) {
    throw createError({
      statusCode: 400,
      message: 'Create collections as one named child of your home endpoint.',
    })
  }
  if (
    input.method === 'POST' &&
    !/<(?:[\w-]+:)?(?:share|share-resource|invite-reply|publish-calendar|unpublish-calendar)\b/.test(
      input.body,
    )
  ) {
    throw createError({
      statusCode: 400,
      message: 'POST is limited to DAV sharing/publishing operations. Use the event tools for scheduling.',
    })
  }
  if (input.method === 'UNLOCK' && !input.lockToken) {
    throw createError({ statusCode: 400, message: 'Provide the Lock-Token returned by LOCK.' })
  }
  const response = await nextcloudRequest(
    await davTarget(kind, input),
    input.method,
    input.body,
    writeHeaders(input),
    kind,
  )
  // PROPPATCH can return 207 even when individual properties failed. Keep the
  // complete multistatus visible so clients never mistake it for atomic success.
  let synchronization: unknown
  try {
    synchronization = await syncDav()
  } catch {
    synchronization = {
      warning:
        'Remote operation completed; local synchronization failed. Do not repeat the write. Refresh later.',
    }
  }
  return {
    remoteApplied: response.status === 207 ? null : true,
    ...response,
    synchronization,
    warning:
      'Inspect every status in a DAV multistatus response. Reauthorize/approve sharing recipients explicitly. Do not blindly retry non-idempotent operations.',
  }
}
async function calendarFreeBusyInScope(collectionId: number, start: string, end: string) {
  if (+new Date(end) <= +new Date(start) || +new Date(end) - +new Date(start) > 366 * 86400000) {
    throw createError({ statusCode: 400, message: 'Use a range of at most 366 days with end after start.' })
  }
  const date = (value: string) => new Date(value).toISOString().replace(/[-:]|\.\d+/g, '')
  return await nextcloudRequest(
    await davTarget('calendar', { collectionId }),
    'REPORT',
    `<c:free-busy-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:time-range start="${xml(date(start))}" end="${xml(date(end))}"/></c:free-busy-query>`,
    { Depth: '1' },
  )
}
async function listCalendarTrashInScope() {
  await requireNextcloud()
  return await advancedDavRead('calendar', {
    endpoint: 'trash',
    relativePath: 'objects',
    method: 'REPORT',
    depth: '1',
    body: `<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:" xmlns:n="http://nextcloud.com/ns"><d:prop><d:getetag/><d:displayname/><n:deleted-at/><n:calendar-uri/></d:prop><c:filter><c:comp-filter name="VCALENDAR"/></c:filter></c:calendar-query>`,
  })
}
async function restoreCalendarTrashInScope(item: string, etag: string) {
  await requireNextcloud()
  if (!/^\d+\.ics$/.test(item)) {
    throw createError({
      statusCode: 400,
      message: 'Use the numeric .ics filename returned by calendar_trash.',
    })
  }
  const source = await davTarget('calendar', { endpoint: 'trash', relativePath: `objects/${item}` })
  const destination = await davTarget('calendar', { endpoint: 'trash', relativePath: `restore/${item}` })
  const result = await nextcloudRequest(source, 'MOVE', '', {
    Destination: destination,
    Overwrite: 'F',
    'If-Match': etag,
  })
  return { restored: true, ...result, synchronization: await syncDav() }
}
async function transferDavObjectInScope(
  kind: DavKind,
  id: number,
  etag: string,
  destinationId: number,
  copy: boolean,
) {
  const row = await davObject(id, kind)
  if (!row.etag || row.etag !== etag) {
    throw createError({ statusCode: 409, message: 'Read the current object ETag before moving/copying.' })
  }
  if (row.collection_id === destinationId) {
    throw createError({ statusCode: 400, message: 'Choose a different destination collection.' })
  }
  const target = await davTarget(kind, {
    collectionId: destinationId,
    relativePath: new URL(row.url).pathname.split('/').at(-1)!,
  })
  const result = await nextcloudRequest(
    await davTarget(kind, { objectId: id }),
    copy ? 'COPY' : 'MOVE',
    '',
    {
      Destination: target,
      Overwrite: 'F',
      'If-Match': etag,
    },
    kind,
  )
  let synchronization: unknown
  try {
    synchronization = await syncDav()
  } catch {
    synchronization = {
      warning: 'Transfer completed remotely; local synchronization failed. Do not repeat the transfer.',
    }
  }
  return {
    transferred: true,
    copied: copy,
    destinationId,
    destinationUrl: target,
    ...result,
    synchronization,
  }
}

/** Runs against the account that owns the target collection or object, or the one chosen for an endpoint. */
function inTargetScope<T>(kind: DavKind, target: DavTarget, work: () => Promise<T>) {
  if (target.collectionId) return inCollectionScope(target.collectionId, work)
  if (target.objectId) return inObjectScope(target.objectId, work)
  return inAccountScope(target.accountId, target.endpoint === 'trash' ? 'nextcloud' : kind, work)
}
export async function davCapabilities(kind: DavKind, collectionId?: number, accountId?: number) {
  return await inTargetScope(
    kind,
    collectionId ? { collectionId } : { accountId },
    async () => await davCapabilitiesInScope(kind, collectionId),
  )
}
export async function advancedDavRead(kind: DavKind, input: Parameters<typeof advancedDavReadInScope>[1]) {
  return await inTargetScope(kind, input, async () => await advancedDavReadInScope(kind, input))
}
export async function advancedDavWrite(kind: DavKind, input: Parameters<typeof advancedDavWriteInScope>[1]) {
  return await inTargetScope(kind, input, async () => await advancedDavWriteInScope(kind, input))
}
export async function calendarFreeBusy(collectionId: number, start: string, end: string) {
  return await inCollectionScope(
    collectionId,
    async () => await calendarFreeBusyInScope(collectionId, start, end),
  )
}
export async function listCalendarTrash(accountId?: number) {
  return await inAccountScope(accountId, 'nextcloud', async () => await listCalendarTrashInScope())
}
export async function restoreCalendarTrash(item: string, etag: string, accountId?: number) {
  return await inAccountScope(
    accountId,
    'nextcloud',
    async () => await restoreCalendarTrashInScope(item, etag),
  )
}
/**
 * Moves an event or contact into another calendar or address book, possibly in another account, and
 * returns its id there.
 */
export async function moveDavObject(kind: DavKind, row: DavObjectRow, collectionId: number) {
  if (!row.etag) {
    throw createError({ statusCode: 409, message: 'Synchronize before moving this; it has no version yet.' })
  }
  const result = await transferDavObject(kind, row.id, row.etag, collectionId, false)
  if ('objectId' in result && typeof result.objectId === 'number') return result.objectId
  const moved = await db()
    .prepare('SELECT id FROM dav_objects WHERE url=?')
    .get<{ id: number }>('destinationUrl' in result ? String(result.destinationUrl) : '')
  if (!moved) {
    throw createError({
      statusCode: 502,
      message: 'It moved, but has not appeared in its new place yet. Refresh in a moment.',
    })
  }
  return moved.id
}
/**
 * Moves or copies an event or contact. Within one account the server does it (MOVE/COPY). Across
 * accounts, which are different logins and often different servers, the item is created in the
 * destination, read back from that server to confirm it exists, and only then removed from the source.
 */
export async function transferDavObject(
  kind: DavKind,
  id: number,
  etag: string,
  destinationId: number,
  copy: boolean,
) {
  const [source, destination] = await Promise.all([accountForObject(id), accountForCollection(destinationId)])
  if (source?.id !== destination?.id) return await transferAcrossAccounts(kind, id, etag, destinationId, copy)
  return await inObjectScope(
    id,
    async () => await transferDavObjectInScope(kind, id, etag, destinationId, copy),
  )
}
async function transferAcrossAccounts(
  kind: DavKind,
  id: number,
  etag: string,
  destinationId: number,
  copy: boolean,
) {
  const row = await davObject(id, kind)
  if (!row.etag || row.etag !== etag) {
    throw createError({ statusCode: 409, message: 'Read the current object ETag before moving/copying.' })
  }
  await davCollection(destinationId, kind)
  const filename = decodeURIComponent(new URL(row.url).pathname.split('/').filter(Boolean).at(-1)!)
  const objectId = await davCreate(kind, destinationId, filename, row.data)
  const created = await davObject(objectId, kind)
  const confirmed = await inCollectionScope(destinationId, async () => {
    const client = await davClient(kind === 'calendar' ? 'caldav' : 'carddav')
    const [remote] =
      kind === 'calendar'
        ? await client.fetchCalendarObjects({
            calendar: { url: created.collection_url },
            objectUrls: [created.url],
          })
        : await client.fetchVCards({
            addressBook: { url: created.collection_url },
            objectUrls: [created.url],
          })
    return typeof remote?.data === 'string' && remote.data.length > 0
  }).catch(() => false)
  if (!confirmed) {
    throw createError({
      statusCode: 502,
      message: 'The destination did not confirm the new copy, so the original was left where it was.',
    })
  }
  if (copy) return { transferred: true, copied: true, destinationId, objectId, acrossAccounts: true }
  try {
    await davDelete(kind, row)
  } catch {
    return {
      transferred: true,
      copied: true,
      destinationId,
      objectId,
      acrossAccounts: true,
      warning: 'The copy exists in the destination, but the original could not be removed. Delete it there.',
    }
  }
  return { transferred: true, copied: false, destinationId, objectId, acrossAccounts: true }
}
