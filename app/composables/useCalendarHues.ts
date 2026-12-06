import { useCalendarList } from './useAccountQuery'
import { calendarHue, type CalendarEvent } from '~/utils/calendar'
import { assignCalendarHues } from '~/utils/calendar-colors'

/** The calendar list and each calendar's distinct hue, shared by every calendar view. */
export function useCalendarHues() {
  const query = useCalendarList()
  const hues = computed(() => assignCalendarHues(query.data.value || []))
  /** By calendar id when known; events from search results may only carry the calendar's name. */
  function hueOf(target: Pick<CalendarEvent, 'calendar' | 'calendarId'> | number) {
    if (typeof target === 'number') return hues.value.get(target) ?? 210
    const hue = target.calendarId === undefined ? undefined : hues.value.get(target.calendarId)
    return hue ?? calendarHue(target.calendar)
  }
  return { calendars: query.data, hues, hueOf }
}
