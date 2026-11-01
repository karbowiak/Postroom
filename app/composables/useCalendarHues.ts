import { useQuery } from '@pinia/colada'
import { calendarHue, type CalendarEvent } from '~/utils/calendar'
import { assignCalendarHues, type CalendarSource } from '~/utils/calendar-colors'

/** The calendar list and each calendar's distinct hue, shared by every calendar view. */
export function useCalendarHues() {
  const request = useRequestFetch()
  const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
  const accountId = session.value?.user?.accountId || ''
  const query = useQuery({
    key: [accountId, 'calendar-list'],
    query: () =>
      request<{ calendars: (CalendarSource & { writable: boolean })[] }>('/api/calendar/calendars').then(
        response => response.calendars,
      ),
    staleTime: 60_000,
  })
  const hues = computed(() => assignCalendarHues(query.data.value || []))
  /** By calendar id when known; events from search results may only carry the calendar's name. */
  function hueOf(target: Pick<CalendarEvent, 'calendar' | 'calendarId'> | number) {
    if (typeof target === 'number') return hues.value.get(target) ?? 210
    const hue = target.calendarId === undefined ? undefined : hues.value.get(target.calendarId)
    return hue ?? calendarHue(target.calendar)
  }
  return { calendars: query.data, hues, hueOf }
}
