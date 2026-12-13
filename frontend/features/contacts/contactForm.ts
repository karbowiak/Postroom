// Pure vCard contact form model, serialization, validation and change-diffing helpers for ContactDialog.
import { signal } from 'nsh'
import type { Signal } from 'nsh'
import {
  blankField, composedName, contactFields, CUSTOM_PROPERTY, EMAIL, fieldShapes, fieldSpec, normalizeField,
} from '../../data/contacts'
import type { ContactDetail, ContactField, ContactInput, FieldSection } from '../../data/contacts'

export interface ContactRow {
  key: number
  id?: string | null
  name: string
  types: Signal<string[]>
  pref: Signal<boolean>
  label: Signal<string>
  customLabel: Signal<boolean>
  /** List fields (nickname, groups) edit one comma-separated string in value[0]. */
  value: Signal<string[]>
}

export interface ContactForm {
  forId: number | null
  card: ContactDetail | null
  rows: Signal<ContactRow[]>
  displayName: Signal<string>
  /** Follow the structured name, as Nextcloud does, until someone types their own display name. */
  autoName: Signal<boolean>
  book: Signal<number>
  moreName: Signal<boolean>
  /** A new photo as a data: URL, null to remove the saved one, undefined to leave it. */
  photo: Signal<string | null | undefined>
}

export const IDENTITY_FIELDS = new Set(['n', 'org', 'title'])
export const CUSTOM_TAG = '__custom'
export const NO_TAG = '__none'

let nextKey = 0

export function makeContactRow(field: Partial<ContactField> & { name: string }): ContactRow {
  const size = fieldShapes[field.name] || 1
  const list = fieldSpec(field.name)?.shape === 'list'
  const value = list ? [(field.value ?? []).filter(Boolean).join(', ')] : [...(field.value ?? [])]
  while (value.length < size) value.push('')
  return {
    key: nextKey++, id: field.id, name: field.name, types: signal(field.types ?? []), pref: signal(field.pref ?? false),
    label: signal(field.label ?? ''), customLabel: signal(Boolean(field.label)), value: signal(value),
  }
}

/** A row as the contract's field; list values split at commas. */
export function plainContactField(item: ContactRow): ContactField {
  const list = fieldSpec(item.name)?.shape === 'list'
  const value = list ? (item.value()[0] ?? '').split(',').map(part => part.trim()).filter(Boolean) : item.value()
  return { id: item.id ?? undefined, name: item.name, types: item.types(), pref: item.pref(), label: item.label(), value }
}

const sameShape = (field: ContactField): ContactField =>
  ({ id: field.id ?? undefined, name: field.name, types: field.types, pref: field.pref, label: field.label, value: field.value })

export function makeContactForm(card: ContactDetail | null, forId: number | null, preferredBook: number): ContactForm {
  const rows = (card?.fields ?? []).map(normalizeField).map(field => makeContactRow(field))
  // The identity block always edits a name, company and title, present or not.
  for (const name of ['n', 'org', 'title']) if (!rows.some(item => item.name === name)) rows.push(makeContactRow({ name }))
  if (!card) rows.push(makeContactRow({ name: 'email' }), makeContactRow({ name: 'tel', types: ['cell'] }))
  const displayName = card?.displayName ?? ''
  return {
    forId, card, rows: signal(rows), displayName: signal(displayName),
    autoName: signal(!displayName || displayName === composedName(rows.map(plainContactField))),
    book: signal(card?.addressBookId ?? preferredBook), moreName: signal(false), photo: signal<string | null | undefined>(undefined),
  }
}

export function contactFormProblem(current: ContactForm | null, isNew: boolean): string {
  if (!current) return 'Loading…'
  const rows = current.rows().map(plainContactField)
  const shown = current.autoName() ? composedName(rows) : current.displayName()
  if (!shown.trim()) return 'Add a name, company or email.'
  if (isNew && !current.book()) return 'Choose an address book.'
  const bad = rows.find(item => item.name === 'email' && !blankField(item) && !EMAIL.test(item.value[0]!.trim()))
  if (bad) return `“${bad.value[0]}” is not an email address.`
  const unlabelled = rows.find(item => fieldSpec(item.name)?.section === 'custom' && !blankField(item) && !item.label.trim())
  return unlabelled ? 'Give each custom field a label.' : ''
}

/** A new contact sends everything; an edit sends only what changed, so untouched vCard data stays put. */
export function buildContactDraft(current: ContactForm): ContactInput {
  const fields = current.rows().map(plainContactField).filter(item => !blankField(item))
  const displayName = current.autoName() ? '' : current.displayName().trim()
  if (!current.card) return { addressBookId: current.book(), displayName, fields, ...(current.photo() ? { photo: current.photo() } : {}) }
  const changed: ContactInput = {}
  if (JSON.stringify(fields) !== JSON.stringify(current.card.fields.map(normalizeField).map(sameShape))) changed.fields = fields
  const name = displayName || composedName(fields)
  if (name !== current.card.displayName) changed.displayName = displayName
  if (current.book() !== current.card.addressBookId) changed.addressBookId = current.book()
  if (current.photo() !== undefined) changed.photo = current.photo()
  return changed
}

export function addFieldItems(current: ContactForm | null, sectionIds: readonly FieldSection[]) {
  const present = new Set(current?.rows().map(item => item.name) ?? [])
  return [
    ...sectionIds.filter(section => section !== 'custom').flatMap(section => Object.entries(contactFields)
      .filter(([name, spec]) => spec.section === section && !IDENTITY_FIELDS.has(name) && name !== 'x-anniversary')
      .map(([name, spec]) => ({ id: name, label: spec.label, disabled: !spec.multiple && present.has(name) }))),
    { id: CUSTOM_PROPERTY, label: 'Custom field' },
  ]
}
