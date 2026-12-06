import { createError } from 'h3'
import { requireNextcloud } from './groupware-config'
import { inAccountScope } from './groupware-accounts'
import { davRequest, davTarget } from './dav-transport'
import { advancedDavRead } from './dav-operations'
import { syncDav } from './dav'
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
  const result = await davRequest(source, 'MOVE', '', {
    Destination: destination,
    Overwrite: 'F',
    'If-Match': etag,
  })
  return { restored: true, ...result, synchronization: await syncDav() }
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
