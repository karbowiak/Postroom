import { z } from 'zod'
import { createError } from 'h3'
import { db } from './db'
import { publishEvent } from './events'
import type { DavKind } from './dav-write'
import { groupwareSyncIntervals, type GroupwarePreferences } from '../../shared/groupware'

const key = 'groupware.preferences'
const interval = z
  .number()
  .int()
  .refine(
    value => groupwareSyncIntervals.some(item => item.value === value),
    'Choose a supported sync interval.',
  )
const storedSchema = z.object({
  defaultCalendarUrl: z.string().nullable(),
  defaultAddressBookUrl: z.string().nullable(),
  syncIntervalMinutes: interval,
})
const defaults: z.infer<typeof storedSchema> = {
  defaultCalendarUrl: null,
  defaultAddressBookUrl: null,
  syncIntervalMinutes: 5,
}
export const groupwarePreferencesSchema = z.object({
  defaultCalendarId: z.number().int().positive().nullable(),
  defaultAddressBookId: z.number().int().positive().nullable(),
  syncIntervalMinutes: interval,
})
function stored() {
  const row = db().prepare('SELECT value FROM app_settings WHERE key=?').get(key) as
    { value: string } | undefined
  if (!row) return { ...defaults }
  return storedSchema.parse(JSON.parse(row.value))
}
function write(value: z.infer<typeof storedSchema>) {
  db()
    .prepare(
      'INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
    )
    .run(key, JSON.stringify(value), Date.now())
}
function collection(kind: DavKind, url: string | null) {
  return url
    ? (db().prepare('SELECT id FROM dav_collections WHERE kind=? AND url=?').get(kind, url) as
        { id: number } | undefined)
    : undefined
}
export function preferredCollectionId(kind: DavKind) {
  const value = stored()
  return (
    collection(kind, kind === 'calendar' ? value.defaultCalendarUrl : value.defaultAddressBookUrl)?.id || null
  )
}
export function creationCollectionId(kind: DavKind, explicit?: number) {
  if (explicit !== undefined) return explicit
  const value = preferredCollectionId(kind)
  if (!value) {
    throw createError({
      statusCode: 400,
      message: `Choose a ${kind === 'calendar' ? 'calendar' : 'contact address book'}, or set a default in Settings → Groupware.`,
    })
  }
  return value
}
export function groupwarePreferences(): GroupwarePreferences {
  return {
    defaultCalendarId: preferredCollectionId('calendar'),
    defaultAddressBookId: preferredCollectionId('contacts'),
    syncIntervalMinutes: stored().syncIntervalMinutes,
  }
}
export function groupwarePreferenceSettings() {
  const list = (kind: DavKind) =>
    db()
      .prepare('SELECT id,name FROM dav_collections WHERE kind=? ORDER BY name COLLATE NOCASE,id')
      .all(kind) as { id: number; name: string }[]
  return { preferences: groupwarePreferences(), calendars: list('calendar'), addressBooks: list('contacts') }
}
function destination(id: number | null, kind: DavKind) {
  if (id === null) return null
  const row = db().prepare('SELECT url FROM dav_collections WHERE id=? AND kind=?').get(id, kind) as
    { url: string } | undefined
  if (!row) {
    throw createError({
      statusCode: 400,
      message: 'Choose a currently synchronized destination of the correct type.',
    })
  }
  return row.url
}
export function saveGroupwarePreferences(input: GroupwarePreferences) {
  const value = groupwarePreferencesSchema.parse(input)
  write({
    defaultCalendarUrl: destination(value.defaultCalendarId, 'calendar'),
    defaultAddressBookUrl: destination(value.defaultAddressBookId, 'contacts'),
    syncIntervalMinutes: value.syncIntervalMinutes,
  })
  publishEvent('settings', { section: 'groupware' })
  return groupwarePreferenceSettings()
}
export function clearGroupwareDefault(kind: DavKind) {
  write({ ...stored(), [kind === 'calendar' ? 'defaultCalendarUrl' : 'defaultAddressBookUrl']: null })
}
export function groupwareSyncDue(now = Date.now()) {
  const minutes = stored().syncIntervalMinutes
  if (!minutes) return false
  const row = db()
    .prepare(
      "SELECT started_at FROM sync_runs WHERE source IN ('groupware','nextcloud') ORDER BY started_at DESC LIMIT 1",
    )
    .get() as { started_at: string } | undefined
  return (
    !row ||
    !Number.isFinite(Date.parse(row.started_at)) ||
    now - Date.parse(row.started_at) >= minutes * 60_000
  )
}
