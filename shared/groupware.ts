export type GroupwarePreferences = {
  defaultCalendarId: number | null
  defaultAddressBookId: number | null
  syncIntervalMinutes: number
  /** Look up event locations with OpenStreetMap and show them on a map. */
  showEventMaps: boolean
}
export const groupwareSyncIntervals = [
  { label: 'Every minute', value: 1 },
  { label: 'Every 5 minutes', value: 5 },
  { label: 'Every 15 minutes', value: 15 },
  { label: 'Every 30 minutes', value: 30 },
  { label: 'Every hour', value: 60 },
  { label: 'Every 6 hours', value: 360 },
  { label: 'Every day', value: 1440 },
  { label: 'Manual refresh only', value: 0 },
]
export const defaultGroupwarePreferences: GroupwarePreferences = {
  defaultCalendarId: null,
  defaultAddressBookId: null,
  syncIntervalMinutes: 5,
  showEventMaps: true,
}
export function groupwareScheduleLabel(minutes: number) {
  return groupwareSyncIntervals.find(item => item.value === minutes)?.label || `Every ${minutes} minutes`
}

/** What each kind of groupware account provides. The kind is fixed once the account exists. */
export type GroupwareAccountKind = 'nextcloud' | 'caldav' | 'carddav'
export const groupwareAccountKinds: {
  kind: GroupwareAccountKind
  label: string
  icon: string
  provides: string
  urlHint: string
}[] = [
  {
    kind: 'nextcloud',
    label: 'Nextcloud',
    icon: 'i-lucide-cloud',
    provides: 'Calendars and contacts, plus sharing, publishing and the calendar trash.',
    urlHint: 'Your Nextcloud address, e.g. https://cloud.example.com',
  },
  {
    kind: 'caldav',
    label: 'CalDAV',
    icon: 'i-lucide-calendar-days',
    provides: 'Calendars from iCloud, Fastmail, Radicale, Baïkal or any CalDAV server.',
    urlHint: 'The CalDAV server address, e.g. https://caldav.fastmail.com',
  },
  {
    kind: 'carddav',
    label: 'CardDAV',
    icon: 'i-lucide-contact-round',
    provides: 'Address books from any CardDAV server.',
    urlHint: 'The CardDAV server address, e.g. https://carddav.fastmail.com',
  },
]
