import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../server/lib/db'
import { listCalendarTrash, restoreCalendarTrash } from '../server/lib/nextcloud-dav'
import { advancedDavRead, advancedDavWrite, davCapabilities } from '../server/lib/dav-operations'
import { davTarget, davRequest, nextcloudDavUrl } from '../server/lib/dav-transport'
import {
  createGroupwareAccount,
  withGroupwareAccount,
  type GroupwareAccount,
} from '../server/lib/groupware-accounts'
const fixtures = vi.hoisted(() => ({ fetch: vi.fn(), sync: vi.fn(), account: vi.fn() }))
vi.mock('../server/lib/outbound-servers', async original => ({
  ...(await original<typeof import('../server/lib/outbound-servers')>()),
  providerFetch: () => fixtures.fetch,
}))
vi.mock('../server/lib/dav', () => ({
  davClient: async () => ({ createAccount: fixtures.account }),
  syncDav: fixtures.sync,
}))
let cloud: GroupwareAccount
let calendar: number
const scopedRequest = (...args: Parameters<typeof davRequest>) =>
  withGroupwareAccount(cloud, () => davRequest(...args))
const scopedTarget = (...args: Parameters<typeof davTarget>) =>
  withGroupwareAccount(cloud, () => davTarget(...args))
beforeEach(async () => {
  await db().prepare('DELETE FROM groupware_accounts').run()
  await db().prepare('DELETE FROM dav_collections').run()
  cloud = await createGroupwareAccount({
    kind: 'nextcloud',
    label: 'Nextcloud',
    url: 'https://cloud.test',
    user: 'alice',
    password: 'fixture-password',
    syncMinutes: null,
  })
  calendar = Number(
    (
      await db()
        .prepare('INSERT INTO dav_collections(kind,url,name,connection_id) VALUES(?,?,?,?)')
        .run('calendar', 'https://cloud.test/remote.php/dav/calendars/alice/work/', 'Work', cloud.id)
    ).lastInsertRowid,
  )
  fixtures.account.mockResolvedValue({
    homeUrl: 'https://cloud.test/remote.php/dav/calendars/alice/',
    principalUrl: 'https://cloud.test/remote.php/dav/principals/users/alice/',
  })
  fixtures.fetch
    .mockReset()
    .mockResolvedValue(new Response('<d:multistatus xmlns:d="DAV:"/>', { status: 207 }))
  fixtures.sync.mockReset().mockResolvedValue({ processed: 1 })
  vi.stubGlobal('fetch', fixtures.fetch)
})
afterEach(() => vi.unstubAllGlobals())
describe('Scoped Nextcloud DAV requests', () => {
  it('rejects external origins, file APIs, credentials, queries and traversal', async () => {
    for (const target of [
      'https://evil.test/remote.php/dav/',
      'https://cloud.test/remote.php/dav/../files/',
      'https://alice:secret@cloud.test/remote.php/dav/',
      'https://cloud.test/remote.php/dav/?download=1',
      'https://cloud.test/ocs/v2.php',
    ]) {
      expect(() => nextcloudDavUrl(target, 'https://cloud.test')).toThrow()
    }
    for (const relativePath of [
      '../bob',
      '%2e%2e/bob',
      'foo%2fbar',
      'foo\\bar',
      '/absolute',
      'foo?download=1',
    ]) {
      await expect(scopedTarget('calendar', { collectionId: calendar, relativePath })).rejects.toThrow()
    }
    expect(fixtures.fetch).not.toHaveBeenCalled()
  })
  it('rejects mismatched kinds and ambiguous targets', async () => {
    await expect(scopedTarget('contacts', { collectionId: calendar })).rejects.toThrow(/not found/)
    await expect(scopedTarget('calendar', { collectionId: calendar, endpoint: 'home' })).rejects.toThrow(
      /exactly one/,
    )
  })
  it('keeps authentication out of returned capability data and exposes real privileges', async () => {
    fixtures.fetch.mockImplementation(async (_url: string, options: RequestInit) =>
      options.method === 'OPTIONS'
        ? new Response('', { headers: { Allow: 'OPTIONS, PROPFIND, REPORT', DAV: '1, calendar-access' } })
        : new Response('<d:current-user-privilege-set>read</d:current-user-privilege-set>', { status: 207 }),
    )
    const result = await davCapabilities('calendar', calendar)
    expect(result.methods).toContain('REPORT')
    expect(result.properties).toContain('privilege')
    expect(JSON.stringify(result)).not.toContain('fixture-password')
    expect(fixtures.fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'error' })
  })
  it('blocks XML entities and non-read reports before sending them', async () => {
    await expect(
      scopedRequest(
        'https://cloud.test/remote.php/dav/',
        'REPORT',
        '<!DOCTYPE x [<!ENTITY y SYSTEM "file:///etc/passwd">]>',
      ),
    ).rejects.toThrow(/entity/)
    await expect(
      advancedDavRead('calendar', {
        collectionId: calendar,
        method: 'REPORT',
        body: '<d:delete/>',
        depth: '0',
      }),
    ).rejects.toThrow(/read-only/)
    expect(fixtures.fetch).not.toHaveBeenCalled()
  })
  it('rejects unconfirmed collection deletion and unsupported POST operations', async () => {
    await expect(
      advancedDavWrite('calendar', {
        collectionId: calendar,
        method: 'DELETE',
        body: '',
        confirmCollectionDelete: false,
      }),
    ).rejects.toThrow(/confirm/)
    await expect(
      advancedDavWrite('calendar', {
        endpoint: 'outbox',
        method: 'POST',
        body: 'BEGIN:VCALENDAR',
        confirmCollectionDelete: false,
      }),
    ).rejects.toThrow(/limited/)
    expect(fixtures.fetch).not.toHaveBeenCalled()
  })
  it('does not pretend a 207 multistatus means every property changed', async () => {
    fixtures.fetch.mockResolvedValueOnce(
      new Response('<d:multistatus><d:status>HTTP/1.1 403 Forbidden</d:status></d:multistatus>', {
        status: 207,
      }),
    )
    const result = await advancedDavWrite('calendar', {
      collectionId: calendar,
      method: 'PROPPATCH',
      body: '<d:propertyupdate/>',
      confirmCollectionDelete: false,
    })
    expect(result.remoteApplied).toBeNull()
    expect(result.data).toContain('403 Forbidden')
    expect(result.warning).toContain('every status')
  })
  it('normalizes precondition failure and bounds response sizes', async () => {
    fixtures.fetch.mockResolvedValueOnce(new Response('', { status: 412 }))
    await expect(scopedRequest('https://cloud.test/remote.php/dav/', 'DELETE')).rejects.toMatchObject({
      statusCode: 409,
    })
    fixtures.fetch.mockResolvedValueOnce(new Response('x'.repeat(2000001)))
    await expect(scopedRequest('https://cloud.test/remote.php/dav/', 'GET')).rejects.toMatchObject({
      statusCode: 413,
    })
  })
  it('allows scheduling availability reads but rejects event invitations on the read tool', async () => {
    const body =
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\nBEGIN:VFREEBUSY\r\nUID:availability\r\nDTSTART:20261101T100000Z\r\nDTEND:20261101T110000Z\r\nORGANIZER:mailto:alice@example.test\r\nATTENDEE:mailto:bob@example.test\r\nEND:VFREEBUSY\r\nEND:VCALENDAR'
    await advancedDavRead('calendar', { endpoint: 'outbox', method: 'FREEBUSY', body, depth: '0' })
    expect(fixtures.fetch.mock.calls[0]![1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'text/calendar; charset=utf-8' },
    })
    await expect(
      advancedDavRead('calendar', {
        endpoint: 'outbox',
        method: 'FREEBUSY',
        body: body.replaceAll('VFREEBUSY', 'VEVENT'),
        depth: '0',
      }),
    ).rejects.toThrow(/invitations are forbidden/)
  })
  it('uses Nextcloud calendar trash and restore paths with conditional MOVE', async () => {
    await listCalendarTrash()
    expect(fixtures.fetch.mock.calls[0]![0]).toBe(
      'https://cloud.test/remote.php/dav/calendars/alice/trashbin/objects',
    )
    fixtures.fetch.mockResolvedValueOnce(new Response(null, { status: 201 }))
    await restoreCalendarTrash('123.ics', '"version"')
    expect(fixtures.fetch.mock.calls.at(-1)![1]).toMatchObject({
      method: 'MOVE',
      headers: {
        'If-Match': '"version"',
        Destination: 'https://cloud.test/remote.php/dav/calendars/alice/trashbin/restore/123.ics',
        Overwrite: 'F',
      },
    })
    await expect(restoreCalendarTrash('../other.ics', '"one"')).rejects.toThrow(/numeric/)
  })
})
