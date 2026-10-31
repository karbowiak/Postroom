export type GroupwarePreferences = {
  defaultCalendarId: number | null
  defaultAddressBookId: number | null
  syncIntervalMinutes: number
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
}
export function groupwareScheduleLabel(minutes: number) {
  return groupwareSyncIntervals.find(item => item.value === minutes)?.label || `Every ${minutes} minutes`
}
