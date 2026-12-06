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
  showEventMaps: z.boolean().default(true),
})
const defaults: z.infer<typeof storedSchema> = {
  defaultCalendarUrl: null,
  defaultAddressBookUrl: null,
  syncIntervalMinutes: 5,
  showEventMaps: true,
}
export const groupwarePreferencesSchema = z.object({
  defaultCalendarId: z.number().int().positive().nullable(),
  defaultAddressBookId: z.number().int().positive().nullable(),
  syncIntervalMinutes: interval,
  showEventMaps: z.boolean().default(true),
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
      message: `Choose a ${kind === 'calendar' ? 'calendar' : 'contact address book'}, or set a default in Settings → Accounts → Defaults & synchronization.`,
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
    showEventMaps: value.showEventMaps,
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
export async function saveGroupwarePreferences(input: z.input<typeof groupwarePreferencesSchema>) {
  const value = groupwarePreferencesSchema.parse(input)
  await writeSetting(key, {
    defaultCalendarUrl: await destination(value.defaultCalendarId, 'calendar'),
    defaultAddressBookUrl: await destination(value.defaultAddressBookId, 'contacts'),
    syncIntervalMinutes: value.syncIntervalMinutes,
    showEventMaps: value.showEventMaps,
  })
  await publishEvent('settings', { section: 'groupware' })
  return await groupwarePreferenceSettings()
}
