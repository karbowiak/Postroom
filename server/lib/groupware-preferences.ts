import { z } from 'zod'
import { createError } from 'h3'
import { db } from './db'
import { publishEvent } from './events'
import { readSetting, writeSetting } from './settings'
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
async function stored() {
  const raw = await readSetting(key)
  return raw === null ? { ...defaults } : storedSchema.parse(JSON.parse(raw))
}
async function collection(kind: DavKind, url: string | null) {
  return url
    ? ((await db().prepare('SELECT id FROM dav_collections WHERE kind=? AND url=?').get(kind, url)) as
        | {
            id: number
          }
        | undefined)
    : undefined
}
export async function preferredCollectionId(kind: DavKind) {
  const value = await stored()
  return (
    (await collection(kind, kind === 'calendar' ? value.defaultCalendarUrl : value.defaultAddressBookUrl))
      ?.id || null
  )
}
export async function creationCollectionId(kind: DavKind, explicit?: number) {
  if (explicit !== undefined) return explicit
  const value = await preferredCollectionId(kind)
  if (!value) {
    throw createError({
      statusCode: 400,
      message: `Choose a ${kind === 'calendar' ? 'calendar' : 'contact address book'}, or set a default in Settings → Groupware.`,
    })
  }
  return value
}
export async function groupwarePreferences(): Promise<GroupwarePreferences> {
  const value = await stored()
  const [calendar, addressBook] = await Promise.all([
    collection('calendar', value.defaultCalendarUrl),
    collection('contacts', value.defaultAddressBookUrl),
  ])
  return {
    defaultCalendarId: calendar?.id ?? null,
    defaultAddressBookId: addressBook?.id ?? null,
    syncIntervalMinutes: value.syncIntervalMinutes,
  }
}
export async function groupwarePreferenceSettings() {
  const list = async (kind: DavKind) =>
    (await db().prepare('SELECT id,name FROM dav_collections WHERE kind=? ORDER BY name,id').all(kind)) as {
      id: number
      name: string
    }[]
  return {
    preferences: await groupwarePreferences(),
    calendars: await list('calendar'),
    addressBooks: await list('contacts'),
  }
}
async function destination(id: number | null, kind: DavKind) {
  if (id === null) return null
  const row = (await db().prepare('SELECT url FROM dav_collections WHERE id=? AND kind=?').get(id, kind)) as
    | {
        url: string
      }
    | undefined
  if (!row) {
    throw createError({
      statusCode: 400,
      message: 'Choose a currently synchronized destination of the correct type.',
    })
  }
  return row.url
}
export async function saveGroupwarePreferences(input: GroupwarePreferences) {
  const value = groupwarePreferencesSchema.parse(input)
  await writeSetting(key, {
    defaultCalendarUrl: await destination(value.defaultCalendarId, 'calendar'),
    defaultAddressBookUrl: await destination(value.defaultAddressBookId, 'contacts'),
    syncIntervalMinutes: value.syncIntervalMinutes,
  })
  await publishEvent('settings', { section: 'groupware' })
  return await groupwarePreferenceSettings()
}
export async function clearGroupwareDefault(kind: DavKind) {
  await writeSetting(key, {
    ...(await stored()),
    [kind === 'calendar' ? 'defaultCalendarUrl' : 'defaultAddressBookUrl']: null,
  })
}
export async function groupwareSyncDue(now = Date.now()) {
  const minutes = (await stored()).syncIntervalMinutes
  if (!minutes) return false
  const row = (await db()
    .prepare(
      "SELECT started_at FROM sync_runs WHERE source IN ('groupware','nextcloud') ORDER BY started_at DESC LIMIT 1",
    )
    .get()) as
    | {
        started_at: string
      }
    | undefined
  return (
    !row ||
    !Number.isFinite(Date.parse(row.started_at)) ||
    now - Date.parse(row.started_at) >= minutes * 60000
  )
}
