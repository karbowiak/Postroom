import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import { type ContactField, fieldSpec } from '../../shared/contact-fields'
import { contactCard } from './dav'
import { davCreate, davDelete, davObject, davUpdate, type DavObjectRow } from './dav-write'
import { moveDavObject } from './dav-transfer'
import { creationCollectionId } from './groupware-preferences'
import {
  decodeValue,
  parseVcard,
  readFields,
  serializeVcard,
  setProperty,
  unescapeText,
  type VcardLine,
  writeFields,
} from './vcard'
const fieldSchema = z.object({
  id: z
    .string()
    .regex(/^\d{1,5}$/)
    .optional(),
  name: z
    .string()
    .regex(/^(x-[a-z0-9-]{1,60}|[a-z-]{1,30})$/)
    .refine(name => !!fieldSpec(name), { message: 'Unknown contact field' }),
  types: z
    .array(
      z
        .string()
        .trim()
        .max(40)
        .regex(/^[\w-]*$/),
    )
    .max(10),
  pref: z.boolean(),
  label: z.string().max(200),
  value: z.array(z.string().max(20000)).max(10),
})
/** A base64 image data URL, or null to remove the photo. About 1.5 MB decoded at most. */
const photo = z
  .string()
  .max(2000000)
  .regex(/^data:image\/(jpeg|png|gif|webp);base64,[A-Za-z0-9+/]+=*$/, 'Use a JPEG, PNG, GIF or WebP image')
  .nullable()
const cardFields = {
  /** FN. Empty means "compose it from the name, company or email". */
  displayName: z.string().trim().max(500),
  fields: z.array(fieldSchema).max(500),
  photo,
}
export const contactCreateSchema = z.object({
  addressBookId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Destination address book; omit to use your saved default.'),
  displayName: cardFields.displayName.default(''),
  fields: cardFields.fields.default([]),
  photo: photo.default(null),
})
// No defaults: a patch only carries what the person edited.
export const contactPatchSchema = z
  .object({
    ...cardFields,
    addressBookId: z
      .number()
      .int()
      .positive()
      .describe('Move the contact to this address book, in any account.'),
  })
  .partial()
  .refine(patch => Object.keys(patch).length > 0, { message: 'Nothing to change' })
export type ContactPatch = z.infer<typeof contactPatchSchema>
const escapeText = (value: string) => value.replace(/\\/g, '\\\\').replace(/[,;]/g, match => `\\${match}`)
/** Stores the photo inline as vCard 3.0 expects: PHOTO;ENCODING=b;TYPE=JPEG:<base64>. */
function setPhoto(lines: VcardLine[], dataUrl: string | null) {
  const kept = lines.filter(line => line.name !== 'photo')
  const match = dataUrl?.match(/^data:image\/(\w+);base64,(.+)$/)
  if (match) {
    kept.push({
      group: '',
      name: 'photo',
      params: { encoding: ['b'], type: [match[1]!.toUpperCase()] },
      value: match[2]!,
    })
  }
  return kept
}
/** A display name from the structured name, then the company, then an email address. */
function composedName(fields: ContactField[]) {
  const value = (name: string) => fields.find(field => field.name === name)?.value || []
  const [family = '', given = '', middle = '', prefix = '', suffix = ''] = value('n')
  const person = [prefix, given, middle, family, suffix]
    .map(part => part.trim())
    .filter(Boolean)
    .join(' ')
  return person || (value('org')[0] || '').trim() || (value('email')[0] || '').trim()
}
/** A structured N for cards that have only a display name: the last word is the family name. */
function structuredName(name: string) {
  const words = name.split(/\s+/).filter(Boolean)
  const family = words.length > 1 ? words.pop()! : ''
  return [family, words.join(' '), '', '', ''].map(escapeText).join(';')
}
function applyCard(lines: VcardLine[], patch: ContactPatch) {
  let next = patch.fields ? writeFields(lines, patch.fields) : lines
  if (patch.photo !== undefined) next = setPhoto(next, patch.photo)
  const current = unescapeText(next.find(line => line.name === 'fn')?.value || '')
  const name = patch.displayName !== undefined ? patch.displayName || composedName(readFields(next)) : current
  if (!name) throw createError({ statusCode: 400, message: 'Give the contact a name, company or email.' })
  if (name !== current) setProperty(next, 'fn', escapeText(name))
  // vCard 3.0 requires N. Derive one from a typed person's name; a company or address gets an empty N.
  const n = next.find(line => line.name === 'n')
  if (!n || decodeValue(n.value, 'structured').every(part => !part)) {
    const typed = patch.displayName || (patch.displayName === undefined ? current : '')
    setProperty(next, 'n', typed ? structuredName(typed) : ';;;;')
  }
  setProperty(next, 'rev', new Date().toISOString().replace(/[-:]|\.\d+/g, ''))
  return serializeVcard(next)
}
export function buildVcard(input: Omit<z.infer<typeof contactCreateSchema>, 'addressBookId'>, uid: string) {
  const lines: VcardLine[] = [
    { group: '', name: 'version', params: {}, value: '3.0' },
    { group: '', name: 'prodid', params: {}, value: '-//Postroom//EN' },
    { group: '', name: 'uid', params: {}, value: uid },
  ]
  return applyCard(lines, input)
}
/** Changes only what the patch carries; photos, keys, unknown properties and untouched lines stay put. */
export function patchVcard(vcard: string, patch: ContactPatch): string {
  const lines = parseVcard(vcard)
  if (!lines.some(line => line.name === 'version')) {
    throw createError({ statusCode: 422, message: 'This contact is not a vCard.' })
  }
  return applyCard(lines, patch)
}
async function readBack(objectId: number) {
  const card = await contactCard(objectId)
  if (!card) throw createError({ statusCode: 500, message: 'The saved contact could not be read back.' })
  return card
}
export async function createContact(input: z.infer<typeof contactCreateSchema>) {
  const { addressBookId, ...card } = input
  const uid = randomUUID()
  const objectId = await davCreate(
    'contacts',
    await creationCollectionId('contacts', addressBookId),
    `${uid}.vcf`,
    buildVcard(card, uid),
  )
  return await readBack(objectId)
}
export async function updateContact(object: number | DavObjectRow, patch: ContactPatch) {
  const { addressBookId, ...changes } = patch
  let row = typeof object === 'number' ? await davObject(object, 'contacts') : object
  if (Object.keys(changes).length) {
    row = await davUpdate('contacts', row, patchVcard(row.data, changes))
  }
  const id =
    addressBookId && addressBookId !== row.collection_id
      ? await moveDavObject('contacts', row, addressBookId)
      : row.id
  return await readBack(id)
}
export async function deleteContact(objectId: number) {
  await davDelete('contacts', await davObject(objectId, 'contacts'))
  return { ok: true }
}
