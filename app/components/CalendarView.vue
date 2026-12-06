<script setup lang="ts">
import { useQuery } from '@pinia/colada'
import {
  type CalendarEvent,
  eventMoment,
  todayKey,
  addDays,
  addMonths,
  monthGrid,
  monthLabel,
  dayLabel,
  shortDay,
  weekdayOf,
  eventDays,
  isoWeek,
} from '~/utils/calendar'
import { parseWorkspacePath } from '~/utils/workspace-routes'
import { collectionSections } from '~/utils/calendar-colors'
import { useCalendarHues } from '../composables/useCalendarHues'

type Placed = { event: CalendarEvent; clock: string; continues: boolean }
type EventPage = { events: CalendarEvent[]; warnings?: string[]; nextOffset: number | null }

const props = defineProps<{ detail?: CalendarEvent | null; search?: string }>()
const panes = useTemplateRef<HTMLElement>('panes')
useViewportSegments(panes)
const route = useRoute()
const router = useRouter()
const request = useRequestFetch()
const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
const accountId = session.value?.user?.accountId || ''
const { remove, save, move } = useCalendarEditing()
const { calendars: calendarList, hueOf } = useCalendarHues()
const toast = useToast()
const today = todayKey()
const weekNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

const queryStart = typeof route.query.start === 'string' ? route.query.start : ''
const initialDay = /^\d{4}-\d{2}-\d{2}$/.test(queryStart)
  ? queryStart
  : props.detail
    ? eventMoment(props.detail.start).day
    : today
const month = ref(initialDay.slice(0, 7))
const selectedDay = ref(initialDay)
/** Hidden calendars, by id: two accounts can each have a calendar called "Personal". */
const hidden = ref<number[]>([])
const isHidden = (event: CalendarEvent) =>
  event.calendarId !== undefined && hidden.value.includes(event.calendarId)
const grid = computed(() => monthGrid(month.value))
const range = computed(() => ({
  start: new Date(`${addDays(grid.value[0]!, -1)}T00:00:00Z`).toISOString(),
  end: new Date(`${addDays(grid.value[41]!, 2)}T00:00:00Z`).toISOString(),
}))

const eventsQuery = useQuery({
  key: () => [accountId, 'calendar-month', month.value, props.search || ''],
  query: async () => {
    const events: CalendarEvent[] = []
    const warnings: string[] = []
    // The API caps a page at 200 occurrences; busy months need a few pages.
    for (let offset = 0, page = 0; page < 10; page++) {
      const response = await request<EventPage>('/api/calendar', {
        query: { ...range.value, query: props.search || undefined, limit: 200, offset },
      })
      events.push(...response.events)
      warnings.push(...(response.warnings || []))
      if (response.nextOffset === null || response.nextOffset === undefined) break
      offset = response.nextOffset
    }
    return { events, warnings }
  },
  staleTime: 5000,
  // Keep the previous month on screen while the next one loads; live refetches stay silent.
  placeholderData: previous => previous,
})
/** The next two weeks from today, independent of the month on screen. */
const upcomingQuery = useQuery({
  key: () => [accountId, 'calendar-upcoming', today],
  query: () =>
    request<EventPage>('/api/calendar', {
      query: {
        start: new Date().toISOString(),
        end: new Date(Date.now() + 14 * 86400_000).toISOString(),
        limit: 200,
      },
    }).then(response => response.events),
  staleTime: 30_000,
})

const allEvents = computed(() => eventsQuery.data.value?.events || [])
const visible = computed(() => allEvents.value.filter(event => !isHidden(event)))
/** Calendars with this month's event counts, in account sections like Apple Calendar. */
const calendars = computed(() => {
  const counts = new Map<number, number>()
  for (const event of allEvents.value) {
    if (event.calendarId === undefined || !eventDays(event).some(day => day.startsWith(month.value))) continue
    counts.set(event.calendarId, (counts.get(event.calendarId) || 0) + 1)
  }
  return (calendarList.value || []).map(item => ({ ...item, count: counts.get(item.id) || 0 }))
})
const sections = computed(() => collectionSections(calendars.value))
const byDay = computed(() => {
  const map = new Map<string, Placed[]>()
  for (const event of visible.value) {
    const clock = eventMoment(event.start).clock
    eventDays(event).forEach((day, index) => {
      if (!map.has(day)) map.set(day, [])
      map.get(day)!.push({ event, clock: index ? '' : clock, continues: index > 0 })
    })
  }
  for (const list of map.values()) {
    list.sort(
      (a, b) =>
        Number(!!a.clock) - Number(!!b.clock) ||
        a.clock.localeCompare(b.clock) ||
        a.event.summary.localeCompare(b.event.summary),
    )
  }
  return map
})
/** Multi-day events become bars spanning their days within each week, stacked in lanes. */
type Bar = {
  event: CalendarEvent
  week: number
  column: number
  span: number
  lane: number
  startsBefore: boolean
  endsAfter: boolean
}
const multiDay = computed(() => visible.value.filter(event => eventDays(event).length > 1))
function weekBars(week: number): Bar[] {
  const days = grid.value.slice(week * 7, week * 7 + 7)
  const laneEnds: number[] = []
  return multiDay.value
    .map(event => {
      const covered = eventDays(event)
      const first = days.findIndex(day => covered.includes(day))
      const last = days.findLastIndex(day => covered.includes(day))
      return { event, covered, first, last }
    })
    .filter(item => item.first >= 0)
    .sort((a, b) => a.first - b.first || b.last - b.first - (a.last - a.first))
    .map(({ event, covered, first, last }) => {
      let lane = laneEnds.findIndex(end => end < first)
      if (lane < 0) lane = laneEnds.length
      laneEnds[lane] = last
      return {
        event,
        week,
        column: first,
        span: last - first + 1,
        lane,
        startsBefore: covered[0]! < days[first]!,
        endsAfter: covered.at(-1)! > days[last]!,
      }
    })
}
const bars = computed(() => Array.from({ length: 6 }, (_, week) => weekBars(week)).flat())
const lanesByWeek = computed(() =>
  Array.from({ length: 6 }, (_, week) =>
    bars.value.filter(bar => bar.week === week).reduce((most, bar) => Math.max(most, bar.lane + 1), 0),
  ),
)
const busyDays = computed(() => new Set(byDay.value.keys()))
const multiDayIds = computed(() => new Set(multiDay.value.map(event => event.id)))
/** Single-day events shown as chips; multi-day ones are drawn as bars instead. */
function chips(day: string) {
  return (byDay.value.get(day) || []).filter(item => !multiDayIds.value.has(item.event.id))
}
function chipLimit(index: number) {
  return Math.max(1, 3 - (lanesByWeek.value[Math.floor(index / 7)] || 0))
}

const monthTotal = computed(
  () =>
    new Set(
      grid.value
        .filter(day => day.startsWith(month.value))
        .flatMap(day => (byDay.value.get(day) || []).map(item => item.event.id)),
    ).size,
)
const selectedEvents = computed(() => byDay.value.get(selectedDay.value) || [])
/** Upcoming events after the selected day's agenda, grouped by day. */
const comingUp = computed(() => {
  const groups = new Map<string, Placed[]>()
  for (const event of upcomingQuery.data.value || []) {
    if (isHidden(event)) continue
    const start = eventMoment(event.start)
    if (start.day <= today) continue
    if (!groups.has(start.day)) groups.set(start.day, [])
    groups.get(start.day)!.push({ event, clock: start.clock, continues: false })
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
})

// ── Event popover and dialog ────────────────────────────────────────────
const peek = ref<{ event: CalendarEvent; anchor: HTMLElement } | null>(null)
const peekOpen = computed({
  get: () => !!peek.value,
  set: value => {
    if (!value) peek.value = null
  },
})
const dialogOpen = ref(false)
const dialogEvent = ref<CalendarEvent | null>(null)
const dialogDay = ref(today)
const entityId = computed(() => parseWorkspacePath(route.path)?.entityId)
function writable(event: CalendarEvent) {
  return !!calendarList.value?.find(item => item.id === event.calendarId)?.writable
}
function peekAt(event: CalendarEvent, origin: MouseEvent) {
  peek.value = { event, anchor: origin.currentTarget as HTMLElement }
}
function expand(event: CalendarEvent) {
  peek.value = null
  dialogEvent.value = event
  dialogOpen.value = true
  // An open event has its own address, so it can be linked, reloaded or bookmarked.
  if (entityId.value !== event.id) {
    void router.replace({ path: `/calendar/${encodeURIComponent(event.id)}`, query: route.query })
  }
}
const dialogAllDay = ref(false)
const dialogTime = ref<string | undefined>()
function create(day = selectedDay.value, allDay = false, time?: string) {
  peek.value = null
  dialogEvent.value = null
  dialogDay.value = day
  dialogAllDay.value = allDay
  dialogTime.value = time
  dialogOpen.value = true
}
async function deleteFromPeek(occurrence: boolean) {
  const event = peek.value?.event
  if (event && (await remove(event, occurrence))) peek.value = null
}
// Deep links (search results, reloads, bookmarks) open the event in the dialog.
watch(
  () => props.detail,
  event => {
    if (!event || event.id !== entityId.value) return
    // Already open: this is the reload that follows opening it from the calendar.
    if (dialogOpen.value && dialogEvent.value?.id === event.id) return
    const day = eventMoment(event.start).day
    selectedDay.value = day
    month.value = day.slice(0, 7)
    expand(event)
  },
  { immediate: true },
)
watch(dialogOpen, value => {
  if (!value && entityId.value) void router.replace({ path: '/calendar', query: route.query })
})
// Links such as the spotlight's "Today" set ?start= while the calendar may already be open.
watch(
  () => route.query.start,
  value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return
    selectedDay.value = value
    month.value = value.slice(0, 7)
  },
)

// ── Right-click menu on days and events ────────────────────────────────
const contextTarget = ref<{ event?: CalendarEvent; day?: string } | null>(null)
const knownEvents = computed(
  () => new Map([...visible.value, ...(upcomingQuery.data.value || [])].map(event => [event.id, event])),
)
/** Remembers what was right-clicked; anywhere else keeps the browser's own menu. */
function pickTarget(origin: MouseEvent) {
  const element = (origin.target as HTMLElement).closest<HTMLElement>('[data-event-id],[data-day]')
  const event = element?.dataset.eventId ? knownEvents.value.get(element.dataset.eventId) : undefined
  if (!element || (element.dataset.eventId && !event)) {
    origin.stopPropagation()
    return
  }
  peek.value = null
  contextTarget.value = event ? { event } : { day: element.dataset.day }
}
async function copy(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast.add({ title: `${label} copied`, icon: 'i-lucide-check' })
  } catch {
    toast.add({ title: 'Could not copy to the clipboard', color: 'warning' })
  }
}
function duplicate(event: CalendarEvent) {
  const { calendarId, summary, location, description, allDay, start, end } = event
  if (calendarId) {
    void save({ calendarId, summary: `${summary} (copy)`, location, description, allDay, start, end })
  }
}
/** Calendars an event can move to: the writable ones besides its own, by account when there are several. */
function moveChoices(event: CalendarEvent) {
  const targets = (calendarList.value || []).filter(item => item.writable && item.id !== event.calendarId)
  return collectionSections(targets).map(section => [
    ...(section.label ? [{ type: 'label' as const, label: section.label }] : []),
    ...section.items.map(item => ({
      label: item.name,
      icon: 'i-lucide-calendar',
      onSelect: () => void move(event, item),
    })),
  ])
}
// ── Dragging events onto a calendar in the sidebar moves them there ─────
const eventDrag = 'application/x-postroom-event'
const dropTarget = ref<number | null>(null)
function dragEvent(origin: DragEvent, event: CalendarEvent) {
  if (!origin.dataTransfer) return
  origin.dataTransfer.setData(eventDrag, event.id)
  origin.dataTransfer.effectAllowed = 'move'
}
function dragOver(origin: DragEvent, calendar: { id: number; writable: boolean }) {
  if (!calendar.writable || !origin.dataTransfer?.types.includes(eventDrag)) return
  origin.preventDefault()
  dropTarget.value = calendar.id
}
function dropEvent(origin: DragEvent, calendar: { id: number; name: string; writable: boolean }) {
  dropTarget.value = null
  const event = knownEvents.value.get(origin.dataTransfer?.getData(eventDrag) || '')
  if (!event || !calendar.writable || event.calendarId === calendar.id || !writable(event)) return
  void move(event, calendar)
}
function eventItems(event: CalendarEvent) {
  const editable = writable(event)
  const destinations = editable ? moveChoices(event) : []
  return [
    [
      { label: 'Open', icon: 'i-lucide-panel-top-open', onSelect: () => expand(event) },
      { label: 'Edit', icon: 'i-lucide-pencil', disabled: !editable, onSelect: () => expand(event) },
      ...(destinations.some(group => group.length)
        ? [{ label: 'Move to', icon: 'i-lucide-folder-input', children: destinations }]
        : []),
      {
        label: 'Duplicate',
        icon: 'i-lucide-copy-plus',
        // Floating times carry no zone, so a copy could not be written back faithfully.
        disabled: !editable || event.floating,
        onSelect: () => duplicate(event),
      },
    ],
    [
      { label: 'Copy title', icon: 'i-lucide-copy', onSelect: () => void copy(event.summary, 'Title') },
      ...(event.location
        ? [
            {
              label: 'Copy location',
              icon: 'i-lucide-map-pin',
              onSelect: () => void copy(event.location, 'Location'),
            },
          ]
        : []),
    ],
    editable
      ? event.recurring
        ? [
            {
              label: 'Delete this occurrence',
              icon: 'i-lucide-calendar-x',
              color: 'error' as const,
              onSelect: () => void remove(event, true),
            },
            {
              label: 'Delete whole series',
              icon: 'i-lucide-trash-2',
              color: 'error' as const,
              onSelect: () => void remove(event, false),
            },
          ]
        : [
            {
              label: 'Delete event',
              icon: 'i-lucide-trash-2',
              color: 'error' as const,
              onSelect: () => void remove(event),
            },
          ]
      : [],
  ]
}
function dayItems(day: string) {
  return [
    [{ label: dayLabel(day), type: 'label' as const }],
    [
      { label: 'New event', icon: 'i-lucide-calendar-plus', onSelect: () => create(day) },
      { label: 'New all-day event', icon: 'i-lucide-sun', onSelect: () => create(day, true) },
    ],
    [
      { label: 'Show agenda', icon: 'i-lucide-list', onSelect: () => selectDay(day) },
      ...(day === today
        ? []
        : [{ label: 'Go to today', icon: 'i-lucide-calendar-check', onSelect: goToday }]),
    ],
  ]
}
const contextItems = computed(() => {
  const target = contextTarget.value
  if (target?.event) return eventItems(target.event)
  return target?.day ? dayItems(target.day) : []
})

function hue(target: CalendarEvent | number) {
  return { '--cal-h': hueOf(target) }
}
// ── Day, week and month views ───────────────────────────────────────────
type CalendarMode = 'day' | 'week' | 'month'
const modes: { value: CalendarMode; label: string }[] = [
  { value: 'day', label: 'Day' },
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
]
const mode = ref<CalendarMode>('month')
/** Monday to Sunday around the selected day; the month query always covers it. */
const weekDays = computed(() => {
  const offset = (new Date(`${selectedDay.value}T00:00:00Z`).getUTCDay() + 6) % 7
  return Array.from({ length: 7 }, (_, index) => addDays(selectedDay.value, index - offset))
})
const heading = computed(() => {
  if (mode.value === 'month') return monthLabel(month.value)
  if (mode.value === 'day') return dayLabel(selectedDay.value)
  const [first, last] = [weekDays.value[0]!, weekDays.value[6]!]
  return `${shortDay(first)} – ${shortDay(last)} ${last.slice(0, 4)}`
})
function shift(count: number) {
  if (mode.value !== 'month') {
    selectDay(addDays(selectedDay.value, count * (mode.value === 'week' ? 7 : 1)))
    return
  }
  month.value = addMonths(month.value, count)
  if (!selectedDay.value.startsWith(month.value)) selectedDay.value = `${month.value}-01`
}
function goToday() {
  month.value = today.slice(0, 7)
  selectedDay.value = today
}
function selectDay(day: string) {
  selectedDay.value = day
  if (!day.startsWith(month.value)) month.value = day.slice(0, 7)
}
function toggleCalendar(id: number) {
  hidden.value = hidden.value.includes(id) ? hidden.value.filter(item => item !== id) : [...hidden.value, id]
}
function clearSearch() {
  void router.replace({ path: route.path, query: { ...route.query, q: undefined } })
}
function timeRange(event: CalendarEvent) {
  const start = eventMoment(event.start)
  const end = eventMoment(event.end)
  const days = eventDays(event)
  if (event.allDay) {
    return days.length > 1 ? `${shortDay(days[0]!)} – ${shortDay(days.at(-1)!)}` : 'All day'
  }
  return start.day === end.day
    ? `${start.clock} – ${end.clock}`
    : `${shortDay(start.day)} ${start.clock} – ${shortDay(end.day)} ${end.clock}`
}
function onKey(event: KeyboardEvent) {
  if ((event.target as HTMLElement)?.closest('input,textarea,[role=dialog]') || !event.altKey) return
  if (event.key === 'ArrowLeft') shift(-1)
  else if (event.key === 'ArrowRight') shift(1)
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <div class="pane-view" @contextmenu.capture="pickTarget">
    <aside class="side-nav" aria-label="Calendars">
      <div class="side-nav-heading">
        <h2>Calendars</h2>
        <span>{{ monthLabel(month) }}</span>
      </div>
      <template v-for="section in sections" :key="section.label">
        <p v-if="section.label" class="side-nav-section cal-account">{{ section.label }}</p>
        <button
          v-for="calendar in section.items"
          :key="calendar.id"
          :class="[
            'side-nav-item',
            'cal-toggle',
            { off: hidden.includes(calendar.id), 'drop-target': dropTarget === calendar.id },
          ]"
          :style="hue(calendar.id)"
          :aria-pressed="!hidden.includes(calendar.id)"
          :title="hidden.includes(calendar.id) ? `Show ${calendar.name}` : `Hide ${calendar.name}`"
          @click="toggleCalendar(calendar.id)"
          @dragover="dragOver($event, calendar)"
          @dragleave="dropTarget = null"
          @drop.prevent="dropEvent($event, calendar)"
        >
          <span class="cal-swatch" aria-hidden="true" />
          <span class="side-nav-name">{{ calendar.name }}</span>
          <span class="side-nav-count">{{ calendar.count }}</span>
        </button>
      </template>
      <p v-if="!calendars.length && !eventsQuery.isPending.value" class="side-nav-section">
        No calendars yet
      </p>
      <CalendarMiniMonth
        :month="month"
        :selected="selectedDay"
        :today="today"
        :busy="busyDays"
        @select="selectDay"
      />
    </aside>

    <UContextMenu :items="contextItems">
      <div ref="panes" class="pane-layout cal-panes">
        <section class="pane cal-month" aria-label="Month">
          <header class="pane-header">
            <div class="pane-title">
              <h1>{{ heading }}</h1>
              <div class="cal-nav">
                <UPopover>
                  <UButton
                    class="calendar-filter-trigger"
                    icon="i-lucide-calendar-check"
                    variant="ghost"
                    color="neutral"
                    aria-label="Choose visible calendars"
                    title="Choose visible calendars"
                    ><span class="calendar-filter-label">Calendars</span></UButton
                  >
                  <template #content>
                    <div class="calendar-filter-list" aria-label="Visible calendars">
                      <template v-for="section in sections" :key="section.label">
                        <p v-if="section.label" class="side-nav-section cal-account">{{ section.label }}</p>
                        <button
                          v-for="calendar in section.items"
                          :key="calendar.id"
                          :class="['side-nav-item', 'cal-toggle', { off: hidden.includes(calendar.id) }]"
                          :style="hue(calendar.id)"
                          :aria-pressed="!hidden.includes(calendar.id)"
                          @click="toggleCalendar(calendar.id)"
                        >
                          <span class="cal-swatch" aria-hidden="true" /><span class="side-nav-name">{{
                            calendar.name
                          }}</span
                          ><UIcon v-if="!hidden.includes(calendar.id)" name="i-lucide-check" />
                        </button>
                      </template>
                      <p v-if="!calendars.length" class="side-nav-section">No calendars yet</p>
                    </div>
                  </template>
                </UPopover>
                <div class="segmented cal-modes" role="group" aria-label="Calendar view">
                  <button
                    v-for="item in modes"
                    :key="item.value"
                    :class="{ active: mode === item.value }"
                    :aria-pressed="mode === item.value"
                    @click="mode = item.value"
                  >
                    {{ item.label }}
                  </button>
                </div>
                <UIcon
                  v-if="eventsQuery.isPlaceholderData.value"
                  name="i-lucide-loader-circle"
                  class="animate-spin muted"
                />
                <UButton icon="i-lucide-plus" size="sm" @click="create()">New event</UButton>
                <UButton
                  icon="i-lucide-chevron-left"
                  variant="ghost"
                  color="neutral"
                  size="sm"
                  aria-label="Previous month"
                  title="Previous month (Alt+←)"
                  @click="shift(-1)"
                />
                <UButton
                  variant="soft"
                  size="xs"
                  :disabled="month === today.slice(0, 7) && selectedDay === today"
                  @click="goToday"
                >
                  Today
                </UButton>
                <UButton
                  icon="i-lucide-chevron-right"
                  variant="ghost"
                  color="neutral"
                  size="sm"
                  aria-label="Next month"
                  title="Next month (Alt+→)"
                  @click="shift(1)"
                />
              </div>
            </div>
            <div class="pane-subline">
              <span role="status">
                {{
                  eventsQuery.isPending.value
                    ? 'Loading…'
                    : mode === 'month'
                      ? `${monthTotal} events this month`
                      : `Week ${isoWeek(selectedDay)}`
                }}
              </span>
              <span class="muted">{{
                mode === 'month'
                  ? 'Double-click a day to add an event'
                  : 'Double-click a time to add an event'
              }}</span>
            </div>
            <button
              v-if="search"
              class="search-filter-chip"
              aria-label="Clear search filter"
              @click="clearSearch"
            >
              <UIcon name="i-lucide-search" />
              <span>{{ search }}</span>
              <UIcon name="i-lucide-x" />
            </button>
            <UAlert
              v-if="eventsQuery.error.value"
              color="error"
              variant="soft"
              description="Could not load events for this month."
            />
            <UAlert
              v-for="warning in eventsQuery.data.value?.warnings || []"
              :key="warning"
              color="warning"
              variant="soft"
              :description="warning"
            />
          </header>

          <CalendarTimeGrid
            v-if="mode !== 'month'"
            class="cal-time-grid"
            :days="mode === 'week' ? weekDays : [selectedDay]"
            :events="visible"
            :today="today"
            :active-id="peek?.event.id"
            :hue-of="hueOf"
            @peek="peekAt"
            @open="expand"
            @create="(day, time) => create(day, !time, time)"
          />
          <template v-else>
            <div class="cal-weekdays" aria-hidden="true">
              <span v-for="name in weekNames" :key="name">{{ name }}</span>
            </div>
            <div :class="['cal-grid', { busy: eventsQuery.isPlaceholderData.value }]">
              <div
                v-for="(day, index) in grid"
                :key="day"
                :class="[
                  'cal-day',
                  {
                    outside: !day.startsWith(month),
                    today: day === today,
                    selected: day === selectedDay,
                    weekend: ['Saturday', 'Sunday'].includes(weekdayOf(day)),
                    past: day < today,
                    'last-column': index % 7 === 6,
                    'last-row': index >= 35,
                  },
                ]"
                :style="{ gridRow: Math.floor(index / 7) + 1, gridColumn: (index % 7) + 1 }"
                :data-day="day"
                @click.self="selectDay(day)"
                @dblclick.self="create(day)"
              >
                <div class="cal-day-head" @click.self="selectDay(day)" @dblclick.self="create(day)">
                  <span v-if="index % 7 === 0" class="cal-week-number" :title="`Week ${isoWeek(day)}`">{{
                    isoWeek(day)
                  }}</span>
                  <button
                    class="cal-day-number"
                    :aria-label="`${dayLabel(day)}, ${byDay.get(day)?.length || 0} events`"
                    :aria-pressed="day === selectedDay"
                    @click="selectDay(day)"
                    @dblclick="create(day)"
                  >
                    {{ Number(day.slice(8, 10)) }}
                  </button>
                </div>
                <span
                  v-if="lanesByWeek[Math.floor(index / 7)]"
                  class="cal-bar-space"
                  :style="{ height: `${lanesByWeek[Math.floor(index / 7)]! * 21}px` }"
                  aria-hidden="true"
                />
                <button
                  v-for="item in chips(day).slice(0, chipLimit(index))"
                  :key="item.event.id"
                  :class="[
                    'cal-chip',
                    {
                      'all-day': !item.clock,
                      active:
                        peek?.event.id === item.event.id || (dialogOpen && dialogEvent?.id === item.event.id),
                    },
                  ]"
                  :style="hue(item.event)"
                  :title="`${item.event.summary || 'Untitled event'} · ${timeRange(item.event)}`"
                  :data-event-id="item.event.id"
                  :draggable="writable(item.event)"
                  @click="peekAt(item.event, $event)"
                  @dblclick.stop="expand(item.event)"
                  @dragstart="dragEvent($event, item.event)"
                >
                  <span class="cal-chip-title">{{ item.event.summary || 'Untitled event' }}</span>
                  <span v-if="item.clock" class="cal-chip-time">{{ item.clock }}</span>
                </button>
                <button v-if="chips(day).length > chipLimit(index)" class="cal-more" @click="selectDay(day)">
                  +{{ chips(day).length - chipLimit(index) }} more
                </button>
                <span class="cal-dots" aria-hidden="true">
                  <span
                    v-for="item in (byDay.get(day) || []).slice(0, 4)"
                    :key="item.event.id"
                    class="cal-dot"
                    :style="hue(item.event)"
                  />
                </span>
              </div>
              <button
                v-for="bar in bars"
                :key="`${bar.event.id}-${bar.week}`"
                :class="[
                  'cal-bar',
                  {
                    'starts-before': bar.startsBefore,
                    'ends-after': bar.endsAfter,
                    active: peek?.event.id === bar.event.id,
                  },
                ]"
                :style="{
                  ...hue(bar.event),
                  gridRow: bar.week + 1,
                  gridColumn: `${bar.column + 1} / span ${bar.span}`,
                  marginTop: `${32 + bar.lane * 21}px`,
                }"
                :title="`${bar.event.summary || 'Untitled event'} · ${timeRange(bar.event)}`"
                :data-event-id="bar.event.id"
                :draggable="writable(bar.event)"
                @click="peekAt(bar.event, $event)"
                @dblclick.stop="expand(bar.event)"
                @dragstart="dragEvent($event, bar.event)"
              >
                <span class="cal-chip-title">{{ bar.event.summary || 'Untitled event' }}</span>
                <span v-if="!bar.event.allDay && !bar.startsBefore" class="cal-chip-time">{{
                  eventMoment(bar.event.start).clock
                }}</span>
              </button>
            </div>
          </template>
        </section>

        <div class="cal-side-stack">
          <section class="pane cal-detail" aria-label="Day agenda">
            <header class="pane-header cal-agenda-head">
              <span class="cal-agenda-date">{{ Number(selectedDay.slice(8, 10)) }}</span>
              <div>
                <h2>{{ selectedDay === today ? 'Today' : weekdayOf(selectedDay) }}</h2>
                <span>{{ dayLabel(selectedDay) }}</span>
              </div>
              <UButton
                icon="i-lucide-plus"
                variant="ghost"
                color="neutral"
                size="sm"
                class="cal-agenda-add"
                :aria-label="`New event on ${dayLabel(selectedDay)}`"
                @click="create(selectedDay)"
              />
            </header>
            <ol v-if="selectedEvents.length" class="pane-scroll cal-agenda">
              <li v-for="item in selectedEvents" :key="item.event.id">
                <button
                  class="list-row cal-agenda-item"
                  :style="hue(item.event)"
                  :data-event-id="item.event.id"
                  @click="peekAt(item.event, $event)"
                >
                  <span class="cal-agenda-time">{{
                    item.clock || (item.continues ? 'Cont.' : 'All day')
                  }}</span>
                  <span class="cal-agenda-copy">
                    <strong>{{ item.event.summary || 'Untitled event' }}</strong>
                    <span v-if="item.event.location"
                      ><UIcon name="i-lucide-map-pin" />{{ item.event.location }}</span
                    >
                    <span v-else>{{ item.event.calendar }}</span>
                  </span>
                </button>
              </li>
            </ol>
            <div v-else class="pane-empty cal-agenda-empty">
              <UIcon name="i-lucide-coffee" />
              <h2>{{ eventsQuery.isPending.value ? 'Loading…' : 'Nothing scheduled' }}</h2>
            </div>
          </section>

          <section class="pane cal-detail" aria-label="Coming up">
            <header class="pane-header cal-upcoming-head">
              <h2><UIcon name="i-lucide-calendar-clock" />Coming up</h2>
              <span class="muted">Next 14 days</span>
            </header>
            <div v-if="comingUp.length" class="pane-scroll cal-upcoming-list">
              <section v-for="[day, items] in comingUp" :key="day" class="cal-upcoming-day">
                <h3>
                  <span>{{ weekdayOf(day).slice(0, 3) }}</span>{{ shortDay(day) }}
                </h3>
                <button
                  v-for="item in items"
                  :key="item.event.id"
                  class="list-row cal-agenda-item"
                  :style="hue(item.event)"
                  :data-event-id="item.event.id"
                  @click="peekAt(item.event, $event)"
                >
                  <span class="cal-agenda-time">{{ item.clock || 'All day' }}</span>
                  <span class="cal-agenda-copy">
                    <strong>{{ item.event.summary || 'Untitled event' }}</strong>
                    <span>{{ item.event.location || item.event.calendar }}</span>
                  </span>
                </button>
              </section>
            </div>
            <div v-else class="pane-empty cal-agenda-empty">
              <UIcon name="i-lucide-sun" />
              <h2>{{ upcomingQuery.isPending.value ? 'Loading…' : 'A quiet two weeks' }}</h2>
            </div>
          </section>
        </div>
      </div>
    </UContextMenu>

    <!-- prioritizePosition lets the card shift sideways: on a phone the agenda row spans the screen, so
         neither side has room and the card would otherwise stay off screen. -->
    <UPopover
      v-model:open="peekOpen"
      :reference="peek?.anchor"
      :content="{
        side: 'right',
        align: 'start',
        sideOffset: 10,
        collisionPadding: 12,
        prioritizePosition: true,
      }"
      :ui="{ content: 'cal-peek' }"
    >
      <template #content>
        <CalendarEventCard
          v-if="peek"
          :event="peek.event"
          :range="timeRange(peek.event)"
          :editable="writable(peek.event)"
          :hue-of="hueOf"
          @expand="expand(peek.event)"
          @close="peek = null"
          @delete="deleteFromPeek"
        />
      </template>
    </UPopover>
    <CalendarEventDialog
      v-model:open="dialogOpen"
      :event="dialogEvent"
      :day="dialogDay"
      :all-day="dialogAllDay"
      :time="dialogTime"
    />
  </div>
</template>

<style>
.cal-panes {
  grid-template-columns: minmax(0, 1fr) 340px;
}

/* Sidebar */
.cal-toggle .cal-swatch {
  flex-shrink: 0;
  width: 12px;
  height: 12px;
  background: oklch(68% 0.15 var(--cal-h));
  border-radius: 4px;
  transition:
    background 0.15s ease-out,
    box-shadow 0.15s ease-out;
}

.cal-toggle.off {
  color: var(--muted);
}

.cal-toggle.off .cal-swatch {
  background: transparent;
  box-shadow: inset 0 0 0 1.5px oklch(68% 0.15 var(--cal-h));
}

/* Month grid */
.cal-nav {
  display: flex;
  gap: 2px;
  align-items: center;
}

.cal-weekdays,
.cal-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
}

.cal-weekdays {
  border-bottom: 1px solid var(--line);
}

.cal-weekdays span {
  padding: 8px 10px;
  font-size: 10px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.08em;
}

.cal-grid {
  flex: 1;
  grid-auto-rows: minmax(96px, 1fr);
  min-height: 0;
  overflow-y: auto;
  transition: opacity 0.2s;
}

.cal-grid.busy {
  opacity: 0.6;
}

.cal-day {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 6px 6px 8px;
  cursor: pointer;
  border-right: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  transition: background 0.12s;
}

.cal-day.last-column {
  border-right: 0;
}

.cal-day.last-row {
  border-bottom: 0;
}

.cal-day:hover {
  background: var(--hover);
}

.cal-day.weekend {
  background: color-mix(in oklab, var(--subtle) 45%, transparent);
}

.cal-day.outside {
  background: color-mix(in oklab, var(--ui-bg-muted) 60%, transparent);
}

.cal-day.outside > :not(.cal-day-number) {
  opacity: 0.55;
}

.cal-day.selected {
  background: var(--selected);
  box-shadow: inset 0 0 0 1px var(--selected-ring);
}

.cal-day-number {
  align-self: auto;
  min-width: 26px;
  height: 26px;
  padding: 0 6px;
  margin-left: auto;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
  cursor: pointer;
  border-radius: 999px;
}

.cal-day.outside .cal-day-number,
.cal-day.past:not(.today) .cal-day-number {
  font-weight: 500;
  color: var(--muted);
}

.cal-day-number:hover {
  background: var(--subtle);
}

.cal-day.today .cal-day-number {
  color: var(--on-accent);
  background: var(--grad);
  box-shadow: 0 3px 12px -3px var(--glow);
}

.cal-chip {
  display: flex;
  gap: 5px;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-width: 0;
  padding: 2px 6px 2px 8px;
  font-size: 11px;
  line-height: 1.45;
  color: var(--ui-text-highlighted);
  text-align: left;
  cursor: pointer;
  border-radius: 5px;
  box-shadow: inset 3px 0 0 oklch(68% 0.15 var(--cal-h));
  transition: background 0.12s;
}

.cal-chip:hover {
  background: oklch(68% 0.15 var(--cal-h) / 16%);
}

.cal-chip::before {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  content: none;
  background: oklch(68% 0.15 var(--cal-h));
  border-radius: 50%;
}

.cal-chip.all-day {
  background: oklch(68% 0.15 var(--cal-h) / 20%);
  box-shadow: inset 3px 0 0 oklch(68% 0.15 var(--cal-h));
}

.cal-chip.all-day::before {
  display: none;
}

.cal-chip.active {
  background: oklch(68% 0.15 var(--cal-h) / 32%);
  box-shadow: inset 0 0 0 1px oklch(70% 0.15 var(--cal-h));
}

.cal-chip-time {
  flex-shrink: 0;
  margin-left: auto;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.cal-chip-title {
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
  white-space: nowrap;
}

.cal-more {
  align-self: flex-start;
  padding: 1px 6px;
  font-size: 10px;
  font-weight: 600;
  color: var(--accent);
  cursor: pointer;
  border-radius: 4px;
}

.cal-more:hover {
  background: var(--active);
}

.cal-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  background: oklch(68% 0.15 var(--cal-h));
  border-radius: 50%;
}

.cal-dots {
  display: none;
}

/* Day agenda */
.cal-agenda-head {
  display: flex;
  gap: 14px;
  align-items: center;
}

.cal-agenda-head h2 {
  font-size: 16px;
  font-weight: 650;
  color: var(--ui-text-highlighted);
}

.cal-agenda-head span:not(.cal-agenda-date) {
  font-size: 12px;
  color: var(--muted);
}

.cal-agenda-date {
  display: grid;
  place-items: center;
  width: 48px;
  height: 48px;
  font-size: 22px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--on-accent);
  background: var(--grad);
  border-radius: 13px;
  box-shadow: 0 8px 20px -10px var(--glow);
}

.cal-agenda {
  display: grid;
  gap: 2px;
  align-content: start;
  padding: 6px;
  margin: 0;
  list-style: none;
}

.cal-agenda-item {
  display: flex;
  gap: 12px;
  align-items: stretch;
  width: 100%;
  padding: 10px;
  text-align: left;
  cursor: pointer;
}

.cal-agenda-time {
  flex: 0 0 48px;
  padding-top: 1px;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.cal-agenda-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding-left: 12px;
  border-left: 3px solid oklch(68% 0.15 var(--cal-h));
}

.cal-agenda-copy strong {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
  white-space: nowrap;
}

.cal-agenda-copy span {
  display: flex;
  gap: 4px;
  align-items: center;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
}

/* Event */

@media (width <= 1250px) {
  .cal-panes {
    grid-template-columns: minmax(0, 1fr) 300px;
  }
}

@media (width <= 900px) {
  .cal-panes {
    grid-template-rows: minmax(480px, 1fr) auto;
    grid-template-columns: 1fr;
    overflow-y: auto;
  }

  .cal-detail {
    min-height: 280px;
  }
}

@media (width <= 700px) {
  .cal-panes {
    grid-template-rows: auto auto;
  }

  .cal-weekdays span {
    padding: 6px 0;
    text-align: center;
  }

  .cal-grid {
    grid-auto-rows: 54px;
  }

  .cal-day {
    align-items: center;
    padding: 4px 2px;
  }

  .cal-day-number {
    align-self: center;
  }

  .cal-chip,
  .cal-more {
    display: none;
  }

  .cal-dots {
    display: flex;
    gap: 3px;
  }

  .cal-dots .cal-dot {
    width: 5px;
    height: 5px;
  }
}

/* Right column: the selected day above the next two weeks. */
.cal-side-stack {
  display: grid;
  grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
  gap: var(--pane-gap);
  min-width: 0;
  min-height: 0;
}

.cal-agenda-add {
  margin-left: auto;
}

.pane-empty.cal-agenda-empty {
  height: auto;
  padding: 28px 16px;
}

.cal-agenda-empty h2 {
  font-size: 14px;
}

.cal-upcoming-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.cal-upcoming-head h2 {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 14px;
  font-weight: 650;
  color: var(--ui-text-highlighted);
}

.cal-upcoming-head .iconify {
  color: var(--accent);
}

.cal-upcoming-head .muted {
  font-size: 12px;
}

.cal-upcoming-list {
  padding: 2px 6px 10px;
}

.cal-upcoming-day h3 {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 10px 10px 4px;
  font-size: 11px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  background: var(--card-solid);
}

.cal-upcoming-day h3 span {
  margin-right: 6px;
  color: var(--accent);
}

/* Day cells: week number on the left of each week, the date on the right (after Apple Calendar). */
.cal-day-head {
  display: flex;
  align-items: center;
  min-height: 26px;
}

.cal-week-number {
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  opacity: 0.7;
}

/* Chips: a coloured bar, the title, then the start time on the right. */

.cal-peek {
  padding: 0;
  overflow: hidden;
  border-radius: var(--radius-card);
}

@media (width <= 900px) {
  .cal-side-stack {
    grid-template-rows: auto auto;
  }
}

/* Multi-day bars sit in the month grid itself, spanning their days; cells keep room for them. */
.cal-bar {
  z-index: 1;
  display: flex;
  gap: 6px;
  align-items: center;
  align-self: start;
  min-width: 0;
  height: 19px;
  padding: 0 8px;
  margin-inline: 4px;
  overflow: hidden;
  font-size: 11px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
  text-align: left;
  cursor: pointer;
  background: oklch(68% 0.15 var(--cal-h) / 24%);
  border-radius: 5px;
  box-shadow: inset 3px 0 0 oklch(68% 0.15 var(--cal-h));
}

.cal-bar:hover {
  background: oklch(68% 0.15 var(--cal-h) / 34%);
}

.cal-bar.active {
  box-shadow:
    inset 3px 0 0 oklch(68% 0.15 var(--cal-h)),
    inset 0 0 0 1px oklch(70% 0.15 var(--cal-h));
}

.cal-bar.starts-before {
  margin-left: 0;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
  box-shadow: none;
}

.cal-bar.ends-after {
  margin-right: 0;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.cal-bar-space {
  flex-shrink: 0;
}

@media (width <= 700px) {
  .cal-bar,
  .cal-bar-space {
    display: none;
  }
}

.cal-modes {
  flex: 0 0 auto;
}

.cal-month > .cal-time-grid {
  flex: 1;
  min-height: 0;
}
</style>
