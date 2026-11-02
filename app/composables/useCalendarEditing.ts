import { useQuery, useQueryCache } from '@pinia/colada'
import type { CalendarEvent } from '~/utils/calendar'
import { requestErrorMessage } from '~/utils/request-error'

export type CalendarSummary = {
  id: number
  name: string
  color: string | null
  writable: boolean
  accountId?: number | null
  accountLabel?: string | null
}
/** What the event form edits. All-day dates are YYYY-MM-DD with an exclusive end; timed ones are ISO. */
export type EventDraft = {
  calendarId: number
  summary: string
  location: string
  description: string
  allDay: boolean
  start: string
  end: string
}

/** Calendar writes through the connected DAV provider. Every change refreshes the calendar views. */
export function useCalendarEditing() {
  const request = useRequestFetch()
  const cache = useQueryCache()
  const toast = useToast()
  const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
  const accountId = session.value?.user?.accountId || ''
  const calendarsQuery = useQuery({
    key: [accountId, 'calendar-list'],
    query: () =>
      request<{ calendars: CalendarSummary[] }>('/api/calendar/calendars').then(
        response => response.calendars,
      ),
    staleTime: 60_000,
  })
  const writableCalendars = computed(() => (calendarsQuery.data.value || []).filter(item => item.writable))

  async function refresh() {
    await Promise.all([
      cache.invalidateQueries({ key: [accountId, 'calendar-month'] }),
      cache.invalidateQueries({ key: [accountId, 'calendar-upcoming'] }),
    ])
  }
  function failure(error: unknown, fallback: string) {
    toast.add({ title: requestErrorMessage(error, fallback), color: 'error', icon: 'i-lucide-circle-alert' })
  }

  async function save(draft: EventDraft, objectId?: number): Promise<CalendarEvent | null> {
    try {
      const { event } = objectId
        ? await $fetch<{ event: CalendarEvent }>(`/api/calendar/events/${objectId}`, {
            method: 'PATCH',
            body: draft,
          })
        : await $fetch<{ event: CalendarEvent }>('/api/calendar/events', { method: 'POST', body: draft })
      await refresh()
      toast.add({ title: objectId ? 'Event updated' : 'Event created', icon: 'i-lucide-calendar-check' })
      return event
    } catch (error) {
      failure(error, 'Could not save the event.')
      return null
    }
  }

  /** Deletes the whole event, or with `occurrence` only that date of a repeating event. */
  async function remove(event: CalendarEvent, occurrence = false) {
    try {
      await $fetch(`/api/calendar/events/${event.objectId}`, {
        method: 'DELETE',
        query: occurrence ? { occurrence: event.start } : undefined,
      })
      await refresh()
      toast.add({ title: occurrence ? 'Occurrence deleted' : 'Event deleted', icon: 'i-lucide-trash-2' })
      return true
    } catch (error) {
      failure(error, 'Could not delete the event.')
      return false
    }
  }

  /** Moves the whole event to another calendar, possibly in another account. */
  async function move(event: CalendarEvent, calendar: { id: number; name: string }) {
    try {
      await $fetch(`/api/calendar/events/${event.objectId}`, {
        method: 'PATCH',
        body: { calendarId: calendar.id },
      })
      await Promise.all([refresh(), cache.invalidateQueries({ key: [accountId, 'calendar-list'] })])
      toast.add({ title: `Moved to ${calendar.name}`, icon: 'i-lucide-calendar-check' })
      return true
    } catch (error) {
      failure(error, 'Could not move the event.')
      return false
    }
  }

  return { calendars: calendarsQuery.data, writableCalendars, save, remove, move }
}
