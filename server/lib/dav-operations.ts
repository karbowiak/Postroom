import { createError } from 'h3'
import ICAL from 'ical.js'
import { requireNextcloud } from './groupware-config'
import { syncDav } from './dav'
import { davObject, type DavKind } from './dav-write'
import { scopedGroupwareAccount, inCollectionScope } from './groupware-accounts'
import { davRequest, davTarget, inTargetScope, type DavTarget } from './dav-transport'
const xml = (value: string) =>
  value.replace(
    /[<>&"']/g,
    char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]!,
  )
const propertyRequest = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="urn:ietf:params:xml:ns:carddav" xmlns:s="http://calendarserver.org/ns/"><d:prop><d:displayname/><d:resourcetype/><d:current-user-privilege-set/><d:supported-report-set/><d:sync-token/><d:owner/><c:supported-calendar-component-set/><c:calendar-timezone/><c:calendar-description/><c:schedule-inbox-URL/><c:schedule-outbox-URL/><c:calendar-user-address-set/><a:supported-address-data/><s:invite/></d:prop></d:propfind>`
async function davCapabilitiesInScope(kind: DavKind, collectionId?: number) {
  const url = await davTarget(kind, collectionId ? { collectionId } : { endpoint: 'home' })
  const [options, properties] = await Promise.all([
    davRequest(url, 'OPTIONS', '', {}, kind),
    davRequest(url, 'PROPFIND', propertyRequest, { Depth: '0' }, kind),
  ])
  const provider = scopedGroupwareAccount()?.kind === 'nextcloud' ? 'nextcloud' : 'generic'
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
    return await davRequest(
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
  return await davRequest(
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
  const response = await davRequest(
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
  return await davRequest(
    await davTarget('calendar', { collectionId }),
    'REPORT',
    `<c:free-busy-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:time-range start="${xml(date(start))}" end="${xml(date(end))}"/></c:free-busy-query>`,
    { Depth: '1' },
  )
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
