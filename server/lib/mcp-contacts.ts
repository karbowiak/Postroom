import { createError } from 'h3'
import type { z } from 'zod'
import { db, safeError } from './db'
import { parseVcard, readFields, unescapeText, serializeVcard, type VcardLine } from './vcard'
import { contactPatchSchema, updateContact } from './contacts-write'
import { readDavObject, requireDavVersion } from './mcp-dav'
import { davUpdate } from './dav-write'
type CardRow = {
  id: number
  collectionId: number
  addressBook: string
  etag: string | null
  data: string
}
async function cards(addressBookId?: number) {
  return (await db()
    .prepare(
      `SELECT o.id,o.collection_id AS "collectionId",c.name AS "addressBook",o.etag,o.data
    FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id
    WHERE c.kind='contacts' AND (?::bigint IS NULL OR c.id=?) ORDER BY o.id`,
    )
    .all(addressBookId ?? null, addressBookId ?? null)) as CardRow[]
}
function summary(row: CardRow) {
  const lines = parseVcard(row.data)
  const fields = readFields(lines)
  const values = (name: string) =>
    fields
      .filter(field => field.name === name)
      .flatMap(field => field.value)
      .filter(Boolean)
  return {
    id: row.id,
    addressBookId: row.collectionId,
    addressBook: row.addressBook,
    etag: row.etag,
    name: unescapeText(lines.find(line => line.name === 'fn')?.value || ''),
    emails: values('email'),
    phones: values('tel'),
    groups: values('categories'),
    fields,
  }
}
export async function searchContacts(
  query: string,
  addressBookId: number | undefined,
  group: string | undefined,
  limit: number,
  offset: number,
) {
  const malformedObjectIds: number[] = []
  const contacts = []
  for (const row of await cards(addressBookId)) {
    try {
      const item = summary(row)
      if (group && !item.groups.some(value => value.toLowerCase() === group.toLowerCase())) continue
      if (query && !JSON.stringify(item).toLowerCase().includes(query.toLowerCase())) continue
      contacts.push(item)
    } catch {
      malformedObjectIds.push(row.id)
    }
  }
  return {
    contacts: contacts.slice(offset, offset + limit),
    total: contacts.length,
    nextOffset: offset + limit < contacts.length ? offset + limit : null,
    malformedObjectIds,
  }
}
export async function updateVersionedContact(
  id: number,
  etag: string,
  patch: z.infer<typeof contactPatchSchema>,
) {
  const row = await requireDavVersion('contacts', id, etag)
  const saved = await updateContact(row, contactPatchSchema.parse(patch))
  return await readDavObject('contacts', saved.id)
}
export async function contactGroups(addressBookId?: number) {
  const groups = new Map<string, Set<number>>()
  for (const row of await cards(addressBookId)) {
    for (const name of summary(row).groups) {
      const ids = groups.get(name) || new Set<number>()
      ids.add(row.id)
      groups.set(name, ids)
    }
  }
  return {
    groups: [...groups]
      .map(([name, ids]) => ({ name, count: ids.size }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }
}
export async function duplicateContacts(addressBookId: number | undefined, limit: number, offset: number) {
  const candidates = new Map<
    string,
    Map<
      number,
      {
        id: number
        name: string
        etag: string | null
      }
    >
  >()
  for (const row of await cards(addressBookId)) {
    const card = summary(row)
    const keys = [
      ...card.emails.map(value => `email:${value.toLowerCase().trim()}`),
      ...card.phones.map(value => `phone:${value.replace(/\D/g, '')}`).filter(value => value.length >= 13),
    ]
    for (const key of keys) {
      const group = candidates.get(key) || new Map()
      group.set(card.id, { id: card.id, name: card.name, etag: card.etag })
      candidates.set(key, group)
    }
  }
  const groups = [...candidates]
    .filter(([, values]) => values.size > 1)
    .map(([match, values]) => ({ match, contacts: [...values.values()] }))
  return {
    groups: groups.slice(offset, offset + limit),
    total: groups.length,
    nextOffset: offset + limit < groups.length ? offset + limit : null,
    note: 'Matching emails/phone numbers are candidates, not proof of the same person.',
  }
}
const escaped = (value: string) => value.replace(/\\/g, '\\\\').replace(/[,;]/g, match => `\\${match}`)
function groupCard(data: string, group: string, action: 'add' | 'remove') {
  const lines = parseVcard(data)
  const current = readFields(lines)
    .filter(field => field.name === 'categories')
    .flatMap(field => field.value)
  const groups = current.filter(value => value.toLowerCase() !== group.toLowerCase())
  if (action === 'add') groups.push(group)
  const next: VcardLine[] = lines.filter(line => !['categories', 'rev'].includes(line.name))
  if (groups.length) {
    next.push({
      name: 'categories',
      group: '',
      params: {},
      value: [...new Set(groups)].map(escaped).join(','),
    })
  }
  next.push({
    name: 'rev',
    group: '',
    params: {},
    value: new Date().toISOString().replace(/[-:]|\.\d+/g, ''),
  })
  return serializeVcard(next)
}
export async function changeContactGroup(
  contacts: {
    id: number
    etag: string
  }[],
  group: string,
  action: 'add' | 'remove',
) {
  if (new Set(contacts.map(contact => contact.id)).size !== contacts.length) {
    throw createError({ statusCode: 400, message: 'Choose distinct contacts.' })
  }
  const updatedIds: number[] = []
  const failures: {
    id: number
    error: string
  }[] = []
  for (const item of contacts) {
    try {
      const row = await requireDavVersion('contacts', item.id, item.etag)
      await davUpdate('contacts', row, groupCard(row.data, group, action))
      updatedIds.push(item.id)
    } catch (error) {
      failures.push({ id: item.id, error: safeError(error) })
    }
  }
  return { updatedIds, failures }
}
