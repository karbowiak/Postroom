import { createTestGroupwareAccount } from './helpers/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ICAL from 'ical.js'
import { db, withLease } from '../server/lib/db'
import { updateContact } from '../server/lib/contacts-write'
import { deleteEvent } from '../server/lib/calendar-write'
import * as reviewed from '../server/lib/mcp-dav'
import { createGroupwareAccount } from '../server/lib/groupware-accounts'
import { clearDavCache } from '../server/lib/dav'
import { patchMcpEvent, createMcpEvent, updateMcpEvent, deleteMcpEvent } from '../server/lib/mcp-calendar'
import {
  davCollections,
  readDavObject,
  putDavObject,
  searchDavObjects,
  validateDavData,
} from '../server/lib/mcp-dav'
import {
  searchContacts,
  duplicateContacts,
  contactGroups,
  changeContactGroup,
  updateVersionedContact,
} from '../server/lib/mcp-contacts'
import { mergedVcard, previewContactMerge, mergeContacts } from '../server/lib/contact-merge'
import { deleteUnusedLabel, discardVersionedDraft } from '../server/lib/mcp-mail'
const client = vi.hoisted(() => ({
  createObject: vi.fn(),
  updateObject: vi.fn(),
  deleteObject: vi.fn(),
  fetchCalendarObjects: vi.fn(),
  fetchVCards: vi.fn(),
}))
vi.mock('../server/lib/dav', async original => ({
  ...(await original<typeof import('../server/lib/dav')>()),
  davClient: async () => client,
}))
let calendar: number
let book: number
const card = (uid: string, extra = '', name = 'Ada') =>
  `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${name}\r\nN:;${name};;;\r\n${extra}\r\nEND:VCARD\r\n`
const series = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:series\r\nDTSTART:20261101T100000Z\r\nDTEND:20261101T110000Z\r\nRRULE:FREQ=DAILY;COUNT=5\r\nSUMMARY:Planning\r\nX-KEEP:preserve\r\nEND:VEVENT\r\nEND:VCALENDAR`
async function seed(collection: number, data: string, suffix = crypto.randomUUID()) {
  const url = `https://cloud.test/remote.php/dav/${collection}/${suffix}`
  return Number(
    (
      await db()
        .prepare(
          'INSERT INTO dav_objects(collection_id,url,etag,data,search_text,synced_at) VALUES(?,?,?,?,?,?)',
        )
        .run(collection, url, '"one"', data, data.toLowerCase(), 'now')
    ).lastInsertRowid,
  )
}
const davService = await createTestGroupwareAccount()
beforeEach(async () => {
  await db().exec('DELETE FROM dav_collections; DELETE FROM live_events;')
  clearDavCache()
  for (const fn of Object.values(client)) fn.mockReset()
  calendar = Number(
    (
      await db()
        .prepare('INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,?,?,?)')
        .run(davService.id, 'calendar', 'https://cloud.test/remote.php/dav/calendars/alice/work/', 'Work')
    ).lastInsertRowid,
  )
  book = Number(
    (
      await db()
        .prepare('INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,?,?,?)')
        .run(
          davService.id,
          'contacts',
          'https://cloud.test/remote.php/dav/addressbooks/users/alice/friends/',
          'Friends',
        )
    ).lastInsertRowid,
  )
  client.createObject.mockResolvedValue(new Response(null, { status: 201, headers: { ETag: '"two"' } }))
  client.updateObject.mockResolvedValue(new Response(null, { status: 204, headers: { ETag: '"two"' } }))
  client.deleteObject.mockResolvedValue(new Response(null, { status: 204 }))
  client.fetchVCards.mockImplementation(async ({ objectUrls }: { objectUrls: string[] }) =>
    objectUrls.map(url => ({ url, etag: '"one"' })),
  )
})
afterEach(() => vi.restoreAllMocks())
describe('Full calendar MCP edits', () => {
  it('refuses unversioned ordinary updates and deletes before contacting DAV', async () => {
    const contact = await seed(book, card('one'))
    const event = await seed(calendar, series)
    await db().prepare('UPDATE dav_objects SET etag=NULL').run()
    await expect(updateContact(contact, { displayName: 'New' })).rejects.toMatchObject({ statusCode: 409 })
    await expect(deleteEvent(event)).rejects.toMatchObject({ statusCode: 409 })
    expect(client.updateObject).not.toHaveBeenCalled()
    expect(client.deleteObject).not.toHaveBeenCalled()
  })
  it('sends the reviewed version when sync refreshes the cache after review', async () => {
    const event = await seed(calendar, series)
    const contact = await seed(book, card('one'))
    const requireVersion = reviewed.requireDavVersion
    vi.spyOn(reviewed, 'requireDavVersion').mockImplementation(async (...args) => {
      const row = await requireVersion(...args)
      await db().prepare('UPDATE dav_objects SET etag=? WHERE id=?').run('"newer"', row.id)
      return row
    })
    await deleteMcpEvent(event, '"one"')
    expect(client.deleteObject).toHaveBeenCalledWith(expect.objectContaining({ etag: '"one"' }))
    await updateVersionedContact(contact, '"one"', { displayName: 'Edited' })
    expect(client.updateObject).toHaveBeenCalledWith(expect.objectContaining({ etag: '"one"' }))
  })
  it('returns the destination contact after a reviewed move', async () => {
    const source = await seed(book, card('one'))
    const other = await createGroupwareAccount({
      kind: 'carddav',
      label: 'Other',
      url: 'https://other.test',
      user: 'other',
      password: 'fixture',
      syncMinutes: null,
    })
    const dest = await db()
      .prepare(
        "INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,'contacts','https://other.test/book/','Other')",
      )
      .run(other.id)
    client.fetchVCards.mockResolvedValue([{ data: card('one'), etag: '"two"' }])
    const result = await updateVersionedContact(source, '"one"', { addressBookId: dest.lastInsertRowid })
    expect(result.id).not.toBe(source)
    expect(result.collectionId).toBe(dest.lastInsertRowid)
  })
  it('creates recurrence, attendees, reminders, privacy and categories', async () => {
    const saved = await createMcpEvent({
      calendarId: calendar,
      summary: 'Planning',
      allDay: false,
      start: '2026-11-01T10:00:00Z',
      end: '2026-11-01T11:00:00Z',
      recurrence: 'FREQ=WEEKLY;COUNT=5',
      attendees: [{ email: 'ada@example.test', role: 'REQ-PARTICIPANT', status: 'NEEDS-ACTION', rsvp: true }],
      organizer: 'owner@example.test',
      reminders: [15],
      categories: ['Work'],
      privacy: 'PRIVATE',
    })
    expect(saved.data).toContain('RRULE:FREQ=WEEKLY;COUNT=5')
    expect(saved.data).toContain('PARTSTAT=NEEDS-ACTION')
    expect(saved.data).toContain('TRIGGER:-PT15M')
    expect(saved.data).toContain('CLASS:PRIVATE')
    expect(saved.etag).toBe('"two"')
  })
  it('changes one occurrence without changing the master or unknown properties', () => {
    const updated = patchMcpEvent(
      series,
      { summary: 'Only Tuesday', start: '2026-11-03T13:00:00Z' },
      '2026-11-03T10:00:00Z',
    )
    const root = new ICAL.Component(ICAL.parse(updated))
    const master = root.getAllSubcomponents('vevent').find(item => !item.hasProperty('recurrence-id'))!
    const exception = root.getAllSubcomponents('vevent').find(item => item.hasProperty('recurrence-id'))!
    expect(master.getFirstPropertyValue('summary')).toBe('Planning')
    expect(master.hasProperty('rrule')).toBe(true)
    expect(exception.getFirstPropertyValue('summary')).toBe('Only Tuesday')
    expect(exception.getFirstPropertyValue('dtstart')!.toString()).toBe('2026-11-03T13:00:00Z')
    expect(exception.getFirstPropertyValue('dtend')!.toString()).toBe('2026-11-03T14:00:00Z')
    expect(exception.getFirstPropertyValue('recurrence-id')!.toString()).toBe('2026-11-03T10:00:00Z')
    expect(updated).toContain('X-KEEP:preserve')
  })
  it('uses conditional writes and rejects stale local/server ETags', async () => {
    const id = await seed(calendar, series)
    await expect(updateMcpEvent(id, '"old"', { summary: 'Wrong' })).rejects.toThrow(/changed/)
    expect(client.updateObject).not.toHaveBeenCalled()
    client.updateObject.mockResolvedValueOnce(new Response(null, { status: 412 }))
    await expect(updateMcpEvent(id, '"one"', { summary: 'Conflict' })).rejects.toThrow(/changed/)
    expect((await readDavObject('calendar', id)).data).toBe(series)
  })
  it('cannot delete an entire non-recurring event through an occurrence argument', async () => {
    const id = await seed(calendar, series.replace('RRULE:FREQ=DAILY;COUNT=5\r\n', ''))
    await expect(deleteMcpEvent(id, '"one"', '2026-11-01T10:00:00Z')).rejects.toThrow(/non-recurring/)
    expect(client.deleteObject).not.toHaveBeenCalled()
  })
  it('rejects phantom instances and recurrence changes on a single occurrence', () => {
    expect(() => patchMcpEvent(series, { summary: 'Wrong' }, '2027-11-03T10:00:00Z')).toThrow(
      /not an occurrence/,
    )
    expect(() => patchMcpEvent(series, { recurrence: 'FREQ=MONTHLY' }, '2026-11-03T10:00:00Z')).toThrow(
      /entire series/,
    )
    const exception = patchMcpEvent(series, { summary: 'Changed once' }, '2026-11-03T10:00:00Z')
    const flattened = patchMcpEvent(exception, { recurrence: null })
    expect(flattened).not.toContain('RRULE:')
    expect(flattened).not.toContain('RECURRENCE-ID:')
  })
  it('supports tasks/journals and arbitrary preserved calendar properties through raw objects', async () => {
    const data = series
      .replaceAll('VEVENT', 'VTODO')
      .replace('SUMMARY:Planning', 'PERCENT-COMPLETE:40\r\nSUMMARY:Planning')
    const saved = await putDavObject('calendar', { collectionId: calendar, data })
    expect(saved.data).toContain('BEGIN:VTODO')
    expect(saved.data).toContain('PERCENT-COMPLETE:40')
    expect((await searchDavObjects('calendar', 'Planning', calendar, 1, 0)).total).toBe(1)
    expect((await searchDavObjects('calendar', 'Planning', undefined, 1, 0)).total).toBe(1)
    expect((await davCollections('calendar')).collections).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: calendar, objectCount: 1 })]),
    )
    expect(() => validateDavData('calendar', data.replace('UID:series', 'UID:changed'), data)).toThrow(
      /Preserve/,
    )
    expect(() => validateDavData('calendar', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR')).toThrow()
  })
})
describe('Contact search, groups and merges', () => {
  it('searches custom fields/groups and scopes results to an address book', async () => {
    const one = await seed(
      book,
      card('one', 'EMAIL:ada@example.test\r\nCATEGORIES:Research,Friends\r\nX-SECRET-HOBBY:Clockwork'),
    )
    await seed(book, card('two', 'EMAIL:ada@example.test\r\nTEL:+45 12345678'))
    expect((await searchContacts('Clockwork', book, 'Research', 10, 0)).contacts[0]!.id).toBe(one)
    expect((await searchContacts('Clockwork', undefined, 'Research', 10, 0)).contacts[0]!.id).toBe(one)
    expect((await searchContacts('', calendar, undefined, 10, 0)).total).toBe(0)
    expect((await contactGroups(book)).groups).toContainEqual({ name: 'Research', count: 1 })
    expect((await duplicateContacts(book, 10, 0)).groups[0]!.contacts).toHaveLength(2)
    expect((await searchContacts('', book, undefined, 1, 0)).nextOffset).toBe(1)
  })
  it('preserves unknown contact properties when editing or changing groups', async () => {
    const id = await seed(book, card('one', 'EMAIL:ada@example.test\r\nX-KEEP:untouched'))
    await updateVersionedContact(id, '"one"', { displayName: 'Ada Lovelace' })
    expect((await readDavObject('contacts', id)).data).toContain('X-KEEP:untouched')
    const changed = await changeContactGroup([{ id, etag: '"two"' }], 'People, Inc.', 'add')
    expect(changed.updatedIds).toEqual([id])
    expect((await contactGroups(book)).groups).toContainEqual({ name: 'People, Inc.', count: 1 })
    expect((await readDavObject('contacts', id)).data).toContain('X-KEEP:untouched')
  })
  it('does not drop photos, keys, custom labels or grouped fields when merging', () => {
    const primary = card(
      'one',
      'EMAIL:ada@example.test\r\nCATEGORIES:Friends\r\nitem1.TEL:12345\r\nitem1.X-ABLabel:Boat',
    )
    const source = card(
      'two',
      'EMAIL:ada@example.test\r\nEMAIL:work@example.test\r\nCATEGORIES:Research\r\nitem1.TEL:54321\r\nitem1.X-ABLabel:Office\r\nX-KEEP:custom\r\nKEY:public-key',
    )
    const merged = mergedVcard(primary, [source])
    expect(merged.data.match(/EMAIL:ada@example.test/g)).toHaveLength(1)
    expect(merged.data).toContain('UID:one')
    expect(merged.data).toContain('postroommerge1-item1.X-ABLABEL:Office')
    expect(merged.data).toContain('CATEGORIES:Friends,Research')
    expect(merged.data).toContain('X-KEEP:custom')
    expect(merged.data).toContain('KEY:public-key')
    expect(merged.conflicts).toEqual([])
    expect(mergedVcard(card('a', 'KEY:ABC'), [card('b', 'KEY:abc')]).data).toContain('KEY:abc')
  })
  it('previews without writes, binds every version and refuses stale previews', async () => {
    const targetId = await seed(book, card('one', 'EMAIL:ada@example.test'))
    const sourceId = await seed(book, card('two', 'TEL:12345678'))
    const input = { targetId, sourceIds: [sourceId] }
    const preview = await previewContactMerge(input)
    expect(client.updateObject).not.toHaveBeenCalled()
    await db().prepare('UPDATE dav_objects SET etag=? WHERE id=?').run('"newer"', sourceId)
    await expect(
      mergeContacts({ ...input, planHash: preview.planHash, deleteSources: true }),
    ).rejects.toThrow(/stale/)
    expect(client.deleteObject).not.toHaveBeenCalled()
  })
  it('checks remote source versions before writing the primary', async () => {
    const targetId = await seed(book, card('one', 'EMAIL:ada@example.test'))
    const sourceId = await seed(book, card('two', 'TEL:12345678'))
    const input = { targetId, sourceIds: [sourceId] }
    client.fetchVCards.mockResolvedValueOnce([{ etag: '"changed"' }])
    await expect(
      mergeContacts({ ...input, planHash: (await previewContactMerge(input)).planHash, deleteSources: true }),
    ).rejects.toThrow(/changed/)
    expect(client.updateObject).not.toHaveBeenCalled()
  })
  it('keeps sources when the primary save fails and reports partial source deletion', async () => {
    const targetId = await seed(book, card('one', 'EMAIL:ada@example.test'))
    const sourceId = await seed(book, card('two', 'TEL:12345678'))
    const input = { targetId, sourceIds: [sourceId] }
    const preview = await previewContactMerge(input)
    client.updateObject.mockResolvedValueOnce(new Response(null, { status: 412 }))
    await expect(
      mergeContacts({ ...input, planHash: preview.planHash, deleteSources: true }),
    ).rejects.toThrow(/changed/)
    expect(client.deleteObject).not.toHaveBeenCalled()
    client.deleteObject.mockResolvedValueOnce(new Response(null, { status: 412 }))
    const result = await mergeContacts({ ...input, planHash: preview.planHash, deleteSources: true })
    expect(result.deletedIds).toEqual([])
    expect(result.retainedSourceIds).toEqual([sourceId])
    expect(result.failures).toHaveLength(1)
    expect((await readDavObject('contacts', targetId)).data).toContain('TEL:12345678')
  })
  it('blocks source deletion when conflicting scalar fields would be lost', async () => {
    const targetId = await seed(book, card('one', 'BDAY:19800101'))
    const sourceId = await seed(book, card('two', 'BDAY:19900101'))
    const input = { targetId, sourceIds: [sourceId] }
    const plan = await previewContactMerge(input)
    expect(plan.conflicts).toHaveLength(1)
    await expect(mergeContacts({ ...input, planHash: plan.planHash, deleteSources: true })).rejects.toThrow(
      /lose conflicting/,
    )
    const result = await mergeContacts({ ...input, planHash: plan.planHash, deleteSources: false })
    expect(result.retainedSourceIds).toEqual([sourceId])
  })
  it('rejects duplicated contacts and malformed/identity-changing raw vCards', async () => {
    const id = await seed(book, card('one'))
    await expect(async () => await previewContactMerge({ targetId: id, sourceIds: [id] })).rejects.toThrow(
      /distinct/,
    )
    expect(() => validateDavData('contacts', card('one') + card('two'))).toThrow(/exactly one/)
    expect(() => validateDavData('contacts', card('two'), card('one'))).toThrow(/Preserve/)
    expect(() => mergedVcard(card('one'), [card('two').replace('VERSION:3.0', 'VERSION:4.0')])).toThrow(
      /different vCard versions/,
    )
  })
})
describe('Label definition removal', () => {
  it('requires the approved draft revision and serializes deletion with server synchronization', async () => {
    const id = crypto.randomUUID()
    await db()
      .prepare(
        'INSERT INTO mail_drafts(id,revision,message_id,data,created_at,updated_at) VALUES(?,?,?,?,0,0)',
      )
      .run(id, 1, `<${id}@fixture.test>`, '{}')
    await expect(discardVersionedDraft(id, 0)).rejects.toThrow(/changed/)
    await withLease(`mail:draft:${id}`, async () => {
      await expect(discardVersionedDraft(id, 1)).rejects.toThrow(/synchronizing/)
    })
    expect(await discardVersionedDraft(id, 1)).toMatchObject({ discarded: true })
    expect(await db().prepare('SELECT 1 FROM mail_drafts WHERE id=?').get(id)).toBeNull()
  })
  it('retains server mirroring work and allows removal of an unused definition', async () => {
    const id = Number(
      (
        await db()
          .prepare('INSERT INTO mail_tags(name,color) VALUES(?,?)')
          .run(`Unused-${crypto.randomUUID()}`, 'violet')
      ).lastInsertRowid,
    )
    await db()
      .prepare(
        "INSERT INTO work_items(kind,item_key,ref,subject,available_at,created_at,updated_at) VALUES('mirror',?,?,'fixture',0,0,0)",
      )
      .run(`${id}:fixture`, id)
    await expect(async () => await deleteUnusedLabel(id)).rejects.toThrow(/mirroring/)
    await db().prepare("DELETE FROM work_items WHERE kind='mirror' AND ref=?").run(id)
    expect(await deleteUnusedLabel(id)).toEqual({ deleted: true, id })
  })
})
