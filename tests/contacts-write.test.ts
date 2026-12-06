import { createTestGroupwareAccount } from './helpers/accounts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../server/lib/db'
import { clearDavCache, contactCard, contactPhoto, listContacts } from '../server/lib/dav'
import {
  buildVcard,
  contactCreateSchema,
  contactPatchSchema,
  createContact,
  deleteContact,
  patchVcard,
  updateContact,
} from '../server/lib/contacts-write'
import { parseVcard, readFields } from '../server/lib/vcard'
import type { ContactField } from '../shared/contact-fields'
const client = vi.hoisted(() => ({
  createObject: vi.fn(),
  updateObject: vi.fn(),
  deleteObject: vi.fn(),
  fetchCalendarObjects: vi.fn(),
  fetchVCards: vi.fn(),
}))
vi.mock('../server/lib/dav', async importOriginal => ({
  ...(await importOriginal<typeof import('../server/lib/dav')>()),
  davClient: async () => client,
}))
const reply = (status: number, etag?: string) =>
  new Response(null, { status, headers: etag ? { ETag: etag } : {} })
const existing = [
  'BEGIN:VCARD',
  'VERSION:3.0',
  'UID:ada-1',
  'FN:Ada Lovelace',
  'N:Lovelace;Ada;;;',
  'EMAIL;TYPE=work:ada@example.test',
  'EMAIL:old@example.test',
  'TEL;TYPE=cell;TYPE=voice:+45 1234',
  'ORG:Analytical;Engines',
  'BDAY:18151210',
  'TZ:Europe/London',
  'item1.TEL:+44 5555',
  'item1.X-ABLabel:Boat',
  'PHOTO;ENCODING=b;TYPE=JPEG:AAAA',
  'ADR;TYPE=home:;;Street 1;London;;1234;UK',
  'X-CUSTOM:keep-me',
  'NOTE:Line one\\nLine\\, two',
  'END:VCARD',
].join('\r\n')
const field = (name: string, value: string[], extra: Partial<ContactField> = {}): ContactField => ({
  name,
  value,
  types: [],
  pref: false,
  label: '',
  ...extra,
})
const fieldsOf = (card: string) => readFields(parseVcard(card))
let bookId = 0
const davService = await createTestGroupwareAccount()
beforeEach(async () => {
  await db().prepare('DELETE FROM dav_collections').run()
  clearDavCache()
  for (const fn of Object.values(client)) fn.mockReset()
  bookId = Number(
    (
      await db()
        .prepare('INSERT INTO dav_collections(connection_id,kind,url,name) VALUES(?,?,?,?)')
        .run(davService.id, 'contacts', 'https://cloud.test/dav/book/', 'Friends')
    ).lastInsertRowid,
  )
})
async function seed(data = existing) {
  return Number(
    (
      await db()
        .prepare('INSERT INTO dav_objects(collection_id,url,etag,data,synced_at) VALUES(?,?,?,?,?)')
        .run(bookId, 'https://cloud.test/dav/book/ada-1.vcf', '"v1"', data, '2026-01-01T00:00:00Z')
    ).lastInsertRowid,
  )
}
const row = async (id: number) =>
  (await db().prepare('SELECT etag,data FROM dav_objects WHERE id=?').get(id)) as
    | {
        etag: string
        data: string
      }
    | undefined
describe('vCard fields', () => {
  it('reads typed, labelled, structured and date fields, hiding identity and photo lines', () => {
    const fields = fieldsOf(existing)
    expect(fields.map(item => item.name)).toEqual([
      'n',
      'email',
      'email',
      'tel',
      'org',
      'bday',
      'tz',
      'tel',
      'adr',
      'x-custom',
      'note',
    ])
    expect(fields.find(item => item.label === 'Boat')).toMatchObject({ name: 'tel', value: ['+44 5555'] })
    expect(fields.find(item => item.name === 'tel')).toMatchObject({ types: ['cell', 'voice'] })
    expect(fields.find(item => item.name === 'bday')!.value).toEqual(['1815-12-10'])
    expect(fields.find(item => item.name === 'tz')!.value).toEqual(['Europe/London'])
    expect(fields.find(item => item.name === 'note')!.value).toEqual(['Line one\nLine, two'])
    expect(fields.find(item => item.name === 'org')!.value).toEqual(['Analytical', 'Engines'])
  })
  it('writes an unchanged field list back byte for byte, apart from REV', () => {
    const card = patchVcard(existing, { fields: fieldsOf(existing) })
    expect(card.replace(/REV:.*\r\n/, '')).toBe(`${existing}\r\n`)
  })
  it('edits, removes and adds fields, keeping parameters and labels in step', () => {
    const fields = fieldsOf(existing)
      .filter(item => item.value[0] !== 'old@example.test')
      .map(item => {
        if (item.label === 'Boat') return { ...item, label: '' }
        if (item.name === 'bday') return { ...item, value: ['1815-12-11'] }
        return item
      })
    fields.push(
      field('x-postroom-field', ['44'], { label: 'Shoe size' }),
      field('url', ['https://example.test/a,b'], { types: ['work'] }),
      field('email', ['new@example.test'], { types: ['home'], pref: true }),
    )
    const card = patchVcard(existing, { fields })
    expect(card).not.toContain('old@example.test')
    expect(card).not.toMatch(/X-ABLabel:Boat/i)
    expect(card).toContain('item1.TEL:+44 5555')
    expect(card).toContain('BDAY:1815-12-11')
    expect(card).toMatch(/item2\.X-POSTROOM-FIELD:44\r\nitem2\.X-ABLABEL:Shoe size/)
    expect(card).toContain('URL;TYPE=work:https://example.test/a,b')
    expect(card).toContain('EMAIL;TYPE=home,pref:new@example.test')
    for (const kept of [
      'PHOTO;ENCODING=b;TYPE=JPEG:AAAA',
      'TZ:Europe/London',
      'X-CUSTOM:keep-me',
      'UID:ada-1',
    ]) {
      expect(card).toContain(kept)
    }
  })
  it('composes FN from the structured name, and gives a company an empty N', () => {
    const person = buildVcard(
      {
        displayName: '',
        fields: [field('n', ['Hopper', 'Grace', 'Brewster', 'Rear Adm.', ''])],
        photo: null,
      },
      'uid-1',
    )
    expect(person).toContain('FN:Rear Adm. Grace Brewster Hopper')
    expect(person).toContain('VERSION:3.0')
    expect(person).toMatch(/REV:\d{8}T\d{6}Z/)
    const company = buildVcard(
      { displayName: '', fields: [field('org', ['Acme', 'Sales'])], photo: null },
      'u2',
    )
    expect(company).toContain('FN:Acme')
    expect(company).toContain('N:;;;;')
    expect(() => buildVcard({ displayName: '', fields: [], photo: null }, 'u3')).toThrow(/name/)
  })
  it('stores a photo inline, reads it back and removes it', async () => {
    const card = patchVcard(existing, { photo: 'data:image/png;base64,iVBORw0KGgo=' })
    expect(card).toContain('PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo=')
    expect(card).not.toContain('AAAA')
    expect(patchVcard(existing, { photo: null })).not.toContain('PHOTO')
    const id = await seed(card)
    const photo = (await contactPhoto(id))!
    expect(photo.type).toBe('image/png')
    expect(photo.bytes.subarray(1, 4).toString()).toBe('PNG')
    expect((await listContacts()).contacts[0]).toMatchObject({ hasPhoto: true, version: '"v1"' })
  })
  it('ignores remote photo URLs so the server never fetches them', async () => {
    const id = await seed(
      existing.replace('PHOTO;ENCODING=b;TYPE=JPEG:AAAA', 'PHOTO;VALUE=uri:https://evil.test/x.jpg'),
    )
    expect(await contactPhoto(id)).toBeNull()
    expect((await listContacts()).contacts[0]!.hasPhoto).toBe(false)
  })
  it('validates input', () => {
    expect(contactCreateSchema.safeParse({ addressBookId: 1 }).success).toBe(true)
    expect(contactPatchSchema.safeParse({ fields: [field('x-<script>', ['x'])] }).success).toBe(false)
    expect(contactPatchSchema.safeParse({ fields: [field('photo', ['x'])] }).success).toBe(false)
    expect(contactPatchSchema.safeParse({}).success).toBe(false)
    // A patch never gains defaults, so changing the photo cannot wipe the fields.
    expect(contactPatchSchema.parse({ photo: null })).toEqual({ photo: null })
    expect(contactPatchSchema.safeParse({ photo: 'data:text/html;base64,AAAA' }).success).toBe(false)
  })
})
describe('contact writes', () => {
  it('creates with If-None-Match and returns the full card', async () => {
    client.createObject.mockResolvedValue(reply(201, '"n1"'))
    const contact = await createContact({
      addressBookId: bookId,
      displayName: 'Grace Hopper',
      fields: [field('email', ['grace@example.test'], { types: ['work'] }), field('org', ['Navy'])],
      photo: null,
    })
    const call = client.createObject.mock.calls[0]![0]
    expect(call.url).toMatch(/^https:\/\/cloud\.test\/dav\/book\/[0-9a-f-]+\.vcf$/)
    expect(call.headers).toMatchObject({ 'If-None-Match': '*' })
    expect(contact).toMatchObject({
      addressBook: 'Friends',
      addressBookId: bookId,
      name: 'Grace Hopper',
      displayName: 'Grace Hopper',
      emails: ['grace@example.test'],
      organization: 'Navy',
    })
    expect(contact.fields.find(item => item.name === 'email')).toMatchObject({ types: ['work'] })
  })
  it('updates with If-Match and refreshes the cached contact', async () => {
    const id = await seed()
    expect((await listContacts()).contacts[0]!.name).toBe('Ada Lovelace')
    client.updateObject.mockResolvedValue(reply(204, '"v2"'))
    const contact = await updateContact(id, { displayName: 'Ada King' })
    expect(client.updateObject).toHaveBeenCalledWith(expect.objectContaining({ etag: '"v1"' }))
    expect(contact.name).toBe('Ada King')
    expect((await contactCard(id))!.fields).toHaveLength(11)
    expect((await listContacts()).contacts[0]!.name).toBe('Ada King')
    expect(await row(id)).toMatchObject({ etag: '"v2"' })
  })
  it('reports a conflict in contact terms', async () => {
    const id = await seed()
    client.updateObject.mockResolvedValue(reply(412))
    await expect(updateContact(id, { displayName: 'x' })).rejects.toMatchObject({
      statusCode: 409,
      message: 'This contact changed on the server. Reload and try again.',
    })
    expect(await row(id)).toMatchObject({ etag: '"v1"' })
  })
  it('deletes remotely and locally, and rejects an unknown address book', async () => {
    const id = await seed()
    client.deleteObject.mockResolvedValue(reply(204))
    await expect(deleteContact(id)).resolves.toEqual({ ok: true })
    expect(await row(id)).toBeFalsy()
    await expect(
      createContact({ addressBookId: 9999, displayName: 'x', fields: [], photo: null }),
    ).rejects.toMatchObject({ statusCode: 404, message: 'Address book not found' })
  })
})
