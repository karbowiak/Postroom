// Calendar state: queries and actions over the API, created once per workspace. It is the
// counterpart of the reference's CalendarView script, useCalendarEditing and useCalendarHues.
import { batch, cleanup, computed, effect, signal, untracked } from 'nsh'
import { addDays, addMonths, assignCalendarHues, calendarHue, collectionSections, DISPLAY_ZONE, eventDays, eventMoment, eventsByDay, monthGrid, spanDays, spanStep, todayKey } from '../data/calendar'
import { sharedKeys } from './shared'
import type { CalendarEvent, CalendarInfo, CalendarMode, EventAlert, PlacedCalendarEvent } from '../data/calendar'
import type { ViewRef } from 'nsh/types'
import type { WorkspaceCore } from './core'
import { errorMessage } from '../api/errors'

/** What the event form saves. All-day dates are YYYY-MM-DD with an exclusive end; timed ones are ISO. */
export type EventDraft = {
  calendarId: number
  summary: string
  location: string
  description: string
  allDay: boolean
  start: string
  end: string
  /** Its alerts, replacing the event's (or the series') on a save. */
  alerts: EventAlert[]
}

/** The event dialog: an existing event, or a new one on `day` (all day, or at `time`). */
export type EventDialogState = { event: CalendarEvent | null; day: string; allDay: boolean; time?: string }


export function createCalendarState(core: WorkspaceCore) {
  const { api, queries, toasts, route, navigate, history } = core
  const dayTick = signal(0)
  const today = computed(() => { dayTick(); return todayKey(core.now()) })
  const mode = signal<CalendarMode>('month')
  const month = signal(today().slice(0, 7))
  const selectedDay = signal(today())
  /** Hidden calendars, by id: two accounts can each have a calendar called "Personal". */
  const hidden = signal<number[]>([])

  // ── Calendars, grouped by account ─────────────────────────────────────
  /** Calendar's queries load while it is on screen. */
  const onCalendar = () => route().view === 'calendar'
  effect(() => {
    if (!onCalendar()) return
    const timer = setInterval(() => {
      if (todayKey(core.now()) !== untracked(today)) dayTick.update(n => n + 1)
    }, 60_000)
    cleanup(() => clearInterval(timer))
  })
  const collections = queries.query(() => onCalendar() ? ['calendar', 'calendars'] : false, () => api.get('/api/calendars'))
  const calendarList = computed<CalendarInfo[] | undefined>(() => collections.data())
  const hues = computed(() => assignCalendarHues(calendarList() ?? []))
  /** A calendar's hue by id; events from elsewhere may only carry the calendar's name. */
  function hueOf(target: Pick<CalendarEvent, 'calendar' | 'calendarId'> | number) {
    if (typeof target === 'number') return hues().get(target) ?? 210
    return hues().get(target.calendarId) ?? calendarHue(target.calendar)
  }
  /** The default calendar for new events and whether event maps are on (calendar configuration). */
  // The event map (features/calendar/EventCard.tsx) shows contacts' addresses too.
  const groupware = core.shared.calendarConfig(() => onCalendar() || route().view === 'contacts')
  const preferences = { data: () => groupware.data() ?? (groupware.error() ? null : undefined), loading: groupware.loading }
  // Alerts of all-day and floating events fire in the user's time zone: without one, the zone the
  // calendar shows (Settings → Calendar changes it).
  let zoneSet = false
  effect(() => {
    const saved = groupware.data()
    if (!saved || saved.timeZone || zoneSet) return
    zoneSet = true
    untracked(() => void api.patch('/api/configuration/calendar', { body: { timeZone: DISPLAY_ZONE } })
      .then(result => queries.setData(sharedKeys.calendarConfig, () => result), () => { zoneSet = false }))
  })
  const writableCalendars = computed(() => (calendarList() ?? []).filter(item => item.writable))
  /** Where a new event goes: the browsed calendar, else the default, else the first writable one. */
  const preferredCalendar = computed(() => {
    const list = writableCalendars()
    const shown = list.filter(item => !hidden().includes(item.id))
    const browsed = hidden().length && shown.length === 1 ? shown[0] : undefined
    return browsed ?? list.find(item => item.id === preferences.data()?.defaultCalendar) ?? list[0]
  })
  /** New events need a calendar that accepts writes. */
  const canCreate = computed(() => writableCalendars().length > 0)
  function writable(event: CalendarEvent) {
    return !!calendarList()?.find(item => item.id === event.calendarId)?.writable
  }

  // ── Events ────────────────────────────────────────────────────────────
  const grid = computed(() => monthGrid(month()))
  const range = computed(() => ({
    start: new Date(`${addDays(grid()[0]!, -1)}T00:00:00Z`).toISOString(),
    end: new Date(`${addDays(grid()[41]!, 2)}T00:00:00Z`).toISOString(),
  }))
  const events = queries.query(() => onCalendar() ? ['calendar', 'month', month()] : false, async key => {
    const keyGrid = monthGrid(key[2] as string)
    const window = {
      start: new Date(`${addDays(keyGrid[0]!, -1)}T00:00:00Z`).toISOString(),
      end: new Date(`${addDays(keyGrid[41]!, 2)}T00:00:00Z`).toISOString(),
    }
    const all: CalendarEvent[] = []
    const warnings: string[] = []
    // The API caps a page at 200 occurrences; busy months need a few pages.
    for (let offset = 0, page = 0; page < 10; page++) {
      const response = await api.get('/api/events', { query: { ...window, limit: 200, offset } })
      if (Array.isArray(response)) break
      all.push(...response.events)
      warnings.push(...response.warnings)
      if (response.nextOffset === null || response.nextOffset === undefined) break
      offset = response.nextOffset
    }
    return { events: all, warnings }
  }, { keepPrevious: true, staleTime: 5000 })
  /** The next two weeks from now, independent of the month on screen. */
  // The archive search's start page lists these too.
  const upcoming = queries.query(() => onCalendar() || core.spotlightOpen() ? ['calendar', 'upcoming', today()] : false, async () => {
    const now = core.now()
    const response = await api.get('/api/events', {
      query: { start: new Date(now).toISOString(), end: new Date(now + 14 * 86_400_000).toISOString(), limit: 200 },
    })
    return Array.isArray(response) ? [] : response.events
  })
  /** The month query is showing the previous month while this one loads. */
  const placeholder = computed(() => events.fetching() && !!events.data())

  const isHidden = (event: CalendarEvent) => hidden().includes(event.calendarId)
  const allEvents = computed(() => events.data()?.events ?? [])
  const visible = computed(() => allEvents().filter(event => !isHidden(event)))
  /** Calendars with this month's event counts. */
  const calendars = computed(() => {
    const counts = new Map<number, number>()
    for (const event of allEvents()) {
      if (!eventDays(event).some(day => day.startsWith(month()))) continue
      counts.set(event.calendarId, (counts.get(event.calendarId) || 0) + 1)
    }
    return (calendarList() ?? []).map(item => ({ ...item, count: counts.get(item.id) || 0 }))
  })
  const sections = computed(() => collectionSections(calendars()))
  const byDay = computed(() => eventsByDay(visible()))
  const busyDays = computed(() => new Set(byDay().keys()))
  const monthTotal = computed(() => new Set(grid().filter(day => day.startsWith(month()))
    .flatMap(day => (byDay().get(day) || []).map(item => item.event.id))).size)
  const selectedEvents = computed(() => byDay().get(selectedDay()) || [])
  /** Upcoming events after today, grouped by day. */
  const comingUp = computed(() => {
    const groups = new Map<string, PlacedCalendarEvent[]>()
    for (const event of upcoming.data() ?? []) {
      if (isHidden(event)) continue
      const start = eventMoment(event.start)
      if (start.day <= today()) continue
      if (!groups.has(start.day)) groups.set(start.day, [])
      groups.get(start.day)!.push({ event, clock: start.clock, continues: false })
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
  })
  /** The days of the time grid; the month query always covers the selected day. */
  const spanned = computed(() => { const m = mode(); return m === 'month' ? [] : spanDays(m, selectedDay()) })
  const known = computed(() => new Map([...allEvents(), ...(upcoming.data() ?? [])].map(event => [event.id, event])))

  // ── Navigation ────────────────────────────────────────────────────────
  /** Which way the last move went: 1 later, -1 earlier, 0 a new view. The grid slides in from that side. */
  const direction = signal(0)
  function selectDay(day: string) {
    batch(() => {
      if (day !== selectedDay()) direction.set(day > selectedDay() ? 1 : -1)
      selectedDay.set(day)
      if (!day.startsWith(month())) month.set(day.slice(0, 7))
    })
  }
  function shift(count: number) {
    const current = mode()
    direction.set(Math.sign(count))
    if (current !== 'month') {
      selectDay(addDays(selectedDay(), count * spanStep[current]))
      return
    }
    batch(() => {
      month.set(addMonths(month(), count))
      if (!selectedDay().startsWith(month())) selectedDay.set(`${month()}-01`)
    })
  }
  function goToday() {
    batch(() => {
      direction.set(today() === selectedDay() ? 0 : today() > selectedDay() ? 1 : -1)
      month.set(today().slice(0, 7))
      selectedDay.set(today())
    })
  }
  function toggleCalendar(id: number) {
    hidden.set(hidden().includes(id) ? hidden().filter(item => item !== id) : [...hidden(), id])
  }

  // ── Peek, dialog and the open event's address ─────────────────────────
  /** The event card beside an event; `anchor` names the element it opened from. */
  const peek = signal<{ event: CalendarEvent; anchor: string; ref?: ViewRef } | null>(null)
  const dialog = signal<EventDialogState | null>(null)
  const entityId = computed(() => route().view === 'calendar' ? route().entityId : undefined)
  const expanded = computed(() => route().view === 'calendar' && !!route().expanded)
  const openEvent = (id: string, open = false) => navigate({ view: 'calendar', entityId: id, ...(open ? { expanded: true } : {}) })
  /** The last card shown, so Back from an event's dialog brings its card back beside the event. */
  let lastPeek: { event: CalendarEvent; anchor: string; ref?: ViewRef } | null = null
  const closeEvent = () => { if (entityId()) navigate({ view: 'calendar' }) }

  /** A press on an event shows its card; the event gets its own address (/calendar/<id>). */
  function peekAt(event: CalendarEvent, anchor: string, ref?: ViewRef) {
    batch(() => {
      lastPeek = { event, anchor, ref }
      peek.set(lastPeek)
      if (entityId() !== event.id) openEvent(event.id)
    })
  }
  function closePeek() {
    batch(() => {
      peek.set(null)
      if (!dialog()) closeEvent()
    })
  }
  /** Opens the event in the dialog, for details and editing. */
  function expand(event: CalendarEvent) {
    batch(() => {
      peek.set(null)
      dialog.set({ event, day: eventMoment(event.start).day, allDay: event.allDay })
      if (entityId() !== event.id || !expanded()) openEvent(event.id, true)
    })
  }
  function create(day = selectedDay(), allDay = false, time?: string) {
    if (!canCreate()) return
    batch(() => {
      peek.set(null)
      dialog.set({ event: null, day, allDay, time })
    })
  }
  /**
   * Closes the dialog. Back (Escape, the platform's back) from an event opened from its card goes
   * back to the card, as the history's Back does; the ✕ closes both.
   */
  function closeDialog(how: 'back' | 'dismiss' = 'dismiss') {
    // A dialog that Back already closed can still report closing: leave the card where it is.
    if (!dialog()) return
    const event = dialog()!.event
    if (how === 'back' && event && expanded() && lastPeek?.event.id === event.id) {
      if (!history.back()) batch(() => { dialog.set(null); peek.set(lastPeek) })
      return
    }
    batch(() => {
      dialog.set(null)
      closeEvent()
    })
  }
  /** Deep links (reloads, bookmarks, search results) open the event in the dialog. */
  const detail = queries.query(() => entityId() ? ['calendar', 'detail', entityId()] : false,
    key => api.get('/api/events/{id}', { params: { id: key[2] as string } }), { staleTime: Infinity })
  effect(() => {
    const id = entityId()
    const open = expanded()
    const found = detail.data()
    untracked(() => {
      if (!id) {
        // Leaving the address (Back) closes what showed the event.
        batch(() => {
          if (peek()) peek.set(null)
          if (dialog()?.event) dialog.set(null)
        })
        return
      }
      // Back from the dialog to the card's address: the dialog closes and the card comes back.
      if (!open && dialog()?.event?.id === id && lastPeek?.event.id === id) {
        batch(() => { dialog.set(null); peek.set(lastPeek) })
        return
      }
      if (!open && peek()?.event.id === id) return
      if (open && dialog()?.event?.id === id) return
      if (!open && lastPeek?.event.id === id && !dialog()) { peek.set(lastPeek); return }
      const event = known().get(id) ?? (found && 'objectId' in found && found.id === id ? found : undefined)
      if (!event) return
      const day = eventMoment(event.start).day
      batch(() => {
        selectedDay.set(day)
        month.set(day.slice(0, 7))
        peek.set(null)
        dialog.set({ event, day, allDay: event.allDay })
      })
    })
  })

  // ── Writes ────────────────────────────────────────────────────────────
  const refreshKeys = () => [['calendar', 'month'], ['calendar', 'upcoming'], ['calendar', 'detail']]
  const saveMutation = queries.mutation(
    (input: { draft: Partial<EventDraft>; objectId?: number }) => input.objectId
      ? api.patch('/api/events/{id}', { params: { id: input.objectId }, body: input.draft })
      : api.post('/api/events', { body: input.draft as EventDraft }),
    { invalidates: refreshKeys },
  )
  const removeMutation = queries.mutation(
    (input: { event: CalendarEvent; occurrence: boolean }) => api.delete('/api/events/{id}', {
      params: { id: input.event.objectId }, query: input.occurrence ? { occurrence: input.event.start } : undefined,
    }),
    { invalidates: refreshKeys },
  )
  async function save(draft: Partial<EventDraft>, objectId?: number, quiet = false) {
    try {
      const saved = await saveMutation.run({ draft, objectId })
      if (!quiet) toasts.notify({ title: objectId ? 'Event updated' : 'Event created', tone: 'success', description: saved.warning ?? undefined })
      return saved
    } catch (error) {
      toasts.notify({ title: errorMessage(error, 'Could not save the event.'), tone: 'error' })
      return null
    }
  }
  /** Deletes the whole event, or with `occurrence` only that date of a repeating event. */
  async function remove(event: CalendarEvent, occurrence = false) {
    try {
      await removeMutation.run({ event, occurrence })
      toasts.notify({ title: occurrence ? 'Occurrence deleted' : 'Event deleted', tone: 'success' })
      if (peek()?.event.id === event.id) closePeek()
      return true
    } catch (error) {
      toasts.notify({ title: errorMessage(error, 'Could not delete the event.'), tone: 'error' })
      return false
    }
  }
  /** Moves the whole event to another calendar, possibly in another account. */
  async function move(event: CalendarEvent, calendar: { id: number; name: string }) {
    const saved = await save({ calendarId: calendar.id }, event.objectId, true)
    if (saved) toasts.notify({ title: `Moved to ${calendar.name}`, tone: 'success', description: saved.warning ?? undefined })
    return !!saved
  }

  return {
    today, mode, month, selectedDay, hidden, collections, calendarList, calendars, sections, hues, hueOf,
    writableCalendars, preferredCalendar, preferences, canCreate, writable, grid, events, upcoming, placeholder, visible, byDay, busyDays, monthTotal,
    selectedEvents, comingUp, spanned, known, direction, selectDay, shift, goToday, toggleCalendar,
    peek, dialog, entityId, peekAt, closePeek, expand, create, closeDialog, detail,
    saving: saveMutation.pending, removing: removeMutation.pending, save, remove, move,
  }
}

export type CalendarState = ReturnType<typeof createCalendarState>
