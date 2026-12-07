<script setup lang="ts">
import { createDragType } from '~/utils/drag'
import { useDropTarget } from '~/composables/useDropTarget'
import { useAccountQuery } from '~/composables/useAccountQuery'
import { useClipboardCopy } from '~/composables/useClipboardCopy'
import {
  type CalendarEvent,
  type PlacedCalendarEvent,
  eventTimeRange,
  eventMoment,
  todayKey,
  addDays,
  addMonths,
  monthGrid,
  monthLabel,
  dayLabel,
  shortDay,
  eventDays,
  isoWeek,
  spanDays,
  spanStep,
  swipePage,
} from '~/utils/calendar'
import { drawerEdge } from '~/composables/useEdgeDrawer'
import { parseWorkspacePath } from '~/utils/workspace-routes'
import { collectionSections, sectionMenuItems } from '~/utils/collections'
import { useCalendarHues } from '../composables/useCalendarHues'

type EventPage = { events: CalendarEvent[]; warnings?: string[]; nextOffset: number | null }

const props = defineProps<{ detail?: CalendarEvent | null; search?: string }>()
const panes = useTemplateRef<HTMLElement>('panes')
useViewportSegments(panes)
const route = useRoute()
const router = useRouter()
const { remove, save, move } = useCalendarEditing()
const { calendars: calendarList, hueOf } = useCalendarHues()
const copy = useClipboardCopy()
const today = todayKey()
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

const eventsQuery = useAccountQuery(
  () => ['calendar-month', month.value, props.search || ''],
  async request => {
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
  {
    staleTime: 5000,
    // Keep the previous month on screen while the next one loads; live refetches stay silent.
    placeholderData: previous => previous,
  },
)
/** The next two weeks from today, independent of the month on screen. */
const upcomingQuery = useAccountQuery(
  () => ['calendar-upcoming', today],
  request =>
    request<EventPage>('/api/calendar', {
      query: {
        start: new Date().toISOString(),
        end: new Date(Date.now() + 14 * 86400_000).toISOString(),
        limit: 200,
      },
    }).then(response => response.events),
  { staleTime: 30_000 },
)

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
  const map = new Map<string, PlacedCalendarEvent[]>()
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
const busyDays = computed(() => new Set(byDay.value.keys()))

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
  const groups = new Map<string, PlacedCalendarEvent[]>()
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
const phone = ref(false)
const coarsePointer = ref(false)
onMounted(() => {
  const query = window.matchMedia('(width < 700px)')
  phone.value = query.matches
  coarsePointer.value = window.matchMedia('(pointer: coarse)').matches
  query.addEventListener('change', event => (phone.value = event.matches))
})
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
const browsedCalendar = computed(() => {
  if (!hidden.value.length) return undefined
  const shown = calendarList.value?.filter(item => !hidden.value.includes(item.id))
  return shown?.length === 1 ? shown[0]?.id : undefined
})
const dialogAllDay = ref(false)
const dialogTime = ref<string | undefined>()
/** New events need a calendar that accepts writes. */
const canCreate = computed(() => (calendarList.value || []).some(calendar => calendar.writable))
function create(day = selectedDay.value, allDay = false, time?: string) {
  if (!canCreate.value) return
  peek.value = null
  dialogEvent.value = null
  dialogDay.value = day
  dialogAllDay.value = allDay
  dialogTime.value = time
  dialogOpen.value = true
}
// Phones put New event in the top bar.
defineExpose({ create: () => create() })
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

function duplicate(event: CalendarEvent) {
  const { calendarId, summary, location, description, allDay, start, end } = event
  if (calendarId) {
    void save({ calendarId, summary: `${summary} (copy)`, location, description, allDay, start, end })
  }
}
/** Calendars an event can move to: the writable ones besides its own, by account when there are several. */
function moveChoices(event: CalendarEvent) {
  const targets = (calendarList.value || []).filter(item => item.writable && item.id !== event.calendarId)
  return sectionMenuItems(collectionSections(targets), 'i-lucide-calendar', item => void move(event, item))
}
// ── Dragging events onto a calendar in the sidebar moves them there ─────
const eventDrag = createDragType('application/x-postroom-event', value =>
  typeof value === 'string' ? value : null,
)
const {
  target: dropTarget,
  over: overDrop,
  leave: leaveDrop,
  drop,
} = useDropTarget<number, string>(eventDrag)
const dragEvent = (origin: DragEvent, event: CalendarEvent) => eventDrag.start(origin, event.id)
function dropEvent(origin: DragEvent, calendar: { id: number; name: string; writable: boolean }) {
  drop(
    origin,
    id => {
      const event = knownEvents.value.get(id)
      if (event && event.calendarId !== calendar.id && writable(event)) void move(event, calendar)
    },
    calendar.writable,
  )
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
      {
        label: 'Copy title',
        icon: 'i-lucide-copy',
        onSelect: () => void copy(event.summary, { success: 'Title copied', icon: 'i-lucide-check' }),
      },
      ...(event.location
        ? [
            {
              label: 'Copy location',
              icon: 'i-lucide-map-pin',
              onSelect: () =>
                void copy(event.location, { success: 'Location copied', icon: 'i-lucide-check' }),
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
type CalendarMode = 'day' | 'days' | 'week' | 'month'
// Phones offer 3 days instead of Week; CSS shows one of the two.
const modes: { value: CalendarMode; label: string; class?: string }[] = [
  { value: 'day', label: 'Day' },
  { value: 'days', label: '3 days', class: 'cal-mode-days' },
  { value: 'week', label: 'Week', class: 'cal-mode-week' },
  { value: 'month', label: 'Month' },
]
const mode = ref<CalendarMode>('month')
/** The phone header's title menu: the view, then the calendars to show. */
const titleMenu = computed(() => [
  modes
    .filter(item => item.value !== 'week')
    .map(item => ({
      label: item.label,
      type: 'checkbox' as const,
      checked: mode.value === item.value,
      onSelect: () => (mode.value = item.value),
    })),
  ...sections.value.map(section => [
    ...(section.label ? [{ label: section.label, type: 'label' as const }] : []),
    ...section.items.map(calendar => ({
      label: calendar.name,
      type: 'checkbox' as const,
      checked: !hidden.value.includes(calendar.id),
      onSelect: (event: Event) => {
        event.preventDefault()
        toggleCalendar(calendar.id)
      },
    })),
  ]),
])
/** The days of the time grid; the month query always covers the selected day. */
const spanned = computed(() => (mode.value === 'month' ? [] : spanDays(mode.value, selectedDay.value)))
const heading = computed(() => {
  if (mode.value === 'month') return monthLabel(month.value)
  if (mode.value === 'day') return dayLabel(selectedDay.value)
  const [first, last] = [spanned.value[0]!, spanned.value.at(-1)!]
  return `${shortDay(first)} – ${shortDay(last)} ${last.slice(0, 4)}`
})
function shift(count: number) {
  if (mode.value !== 'month') {
    selectDay(addDays(selectedDay.value, count * spanStep[mode.value]))
    return
  }
  month.value = addMonths(month.value, count)
  if (!selectedDay.value.startsWith(month.value)) selectedDay.value = `${month.value}-01`
}
// A sideways swipe on the Day or 3 days grid pages it; Week pans instead on a phone.
let swipeFrom: { x: number; y: number } | undefined
function swipeStart(event: TouchEvent) {
  const touch = event.touches[0]
  swipeFrom =
    event.touches.length === 1 && touch && touch.clientX > drawerEdge && mode.value !== 'week'
      ? { x: touch.clientX, y: touch.clientY }
      : undefined
}
function swipeEnd(event: TouchEvent) {
  const touch = event.changedTouches[0]
  if (!swipeFrom || !touch) return
  const page = swipePage(touch.clientX - swipeFrom.x, touch.clientY - swipeFrom.y)
  swipeFrom = undefined
  if (page) shift(page)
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
useHotkeys(
  bindShortcuts({
    'calendar-previous': { handler: () => shift(-1) },
    'calendar-next': { handler: () => shift(1) },
  }),
)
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
          @dragover="overDrop($event, calendar.id, calendar.writable)"
          @dragleave="leaveDrop"
          @drop="dropEvent($event, calendar)"
        >
          <span class="cal-swatch" aria-hidden="true" />
          <span class="side-nav-name">{{ calendar.name }}</span>
          <span class="side-nav-count">{{ calendar.count }}</span>
        </button>
      </template>
      <p v-if="!calendars.length && !eventsQuery.isPending.value" class="side-nav-note">No calendars yet</p>
      <CalendarMiniMonth
        :month="month"
        :selected="selectedDay"
        :today="today"
        :busy="busyDays"
        @select="selectDay"
      />
    </aside>

    <!-- A touch screen holds a finger to create an event instead; the right-click menu stays off there. -->
    <UContextMenu :items="contextItems" :disabled="coarsePointer">
      <div ref="panes" class="pane-layout cal-panes">
        <section class="pane cal-month" aria-label="Month">
          <header class="pane-header">
            <div class="pane-title">
              <h1>{{ heading }}</h1>
              <UDropdownMenu :items="titleMenu" :content="{ align: 'start' }" class="cal-title-menu">
                <UButton
                  variant="ghost"
                  color="neutral"
                  trailing-icon="i-lucide-chevron-down"
                  class="cal-title-button"
                  >{{ heading }}</UButton
                >
              </UDropdownMenu>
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
                      <p v-if="!calendars.length" class="side-nav-note">No calendars yet</p>
                    </div>
                  </template>
                </UPopover>
                <SegmentedControl v-model="mode" label="Calendar view" :items="modes" class="cal-modes" />
                <UIcon
                  v-if="eventsQuery.isPlaceholderData.value"
                  name="i-lucide-loader-circle"
                  class="animate-spin muted"
                />
                <UButton v-if="canCreate" class="cal-new" icon="i-lucide-plus" size="sm" @click="create()"
                  >New event</UButton
                >
                <!-- Previous, Today and Next wrap together on a narrow phone. -->
                <span class="cal-step">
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
                </span>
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

          <CalendarWeekStrip
            v-if="mode !== 'month' && phone"
            :selected="selectedDay"
            :today="today"
            :busy-days="busyDays"
            @select="selectDay"
          />
          <CalendarTimeGrid
            v-if="mode !== 'month'"
            class="cal-time-grid"
            :days="spanned"
            :events="visible"
            :today="today"
            :active-id="peek?.event.id"
            :hue-of="hueOf"
            data-swipe-exempt
            @touchstart.passive="swipeStart"
            @touchend="swipeEnd"
            @peek="peekAt"
            @open="expand"
            @create="(day, time) => create(day, !time, time)"
          />
          <!-- The grid has no single root, so the swipe that pages months listens on this wrapper. -->
          <div
            v-else
            class="cal-month-swipe"
            data-swipe-exempt
            @touchstart.passive="swipeStart"
            @touchend="swipeEnd"
          >
            <CalendarMonthGrid
              :grid="grid"
              :month="month"
              :today="today"
              :selected-day="selectedDay"
              :events="visible"
              :by-day="byDay"
              :busy="eventsQuery.isPlaceholderData.value"
              :active-id="peek?.event.id"
              :open-id="dialogOpen ? dialogEvent?.id : undefined"
              :hue="hue"
              :writable="writable"
              @select="selectDay"
              @peek="peekAt"
              @open="expand"
              @create="create"
              @drag="dragEvent"
            />
          </div>
        </section>

        <CalendarAgenda
          :day="selectedDay"
          :today="today"
          :events="selectedEvents"
          :coming-up="comingUp"
          :pending="eventsQuery.isPending.value"
          :upcoming-pending="upcomingQuery.isPending.value"
          :hue="hue"
          :can-create="canCreate"
          @create="create"
          @peek="peekAt"
        />
      </div>
    </UContextMenu>

    <!-- prioritizePosition lets the card shift sideways: on a phone the agenda row spans the screen, so
         neither side has room and the card would otherwise stay off screen. -->
    <!-- A phone shows the event as a sheet from the bottom instead of a card beside the row. -->
    <UDrawer
      v-if="phone"
      v-model:open="peekOpen"
      :title="peek?.event.summary || 'Event'"
      :ui="{ content: 'cal-sheet postroom-sheet' }"
    >
      <template #content>
        <CalendarEventCard
          v-if="peek"
          :event="peek.event"
          :range="eventTimeRange(peek.event)"
          :editable="writable(peek.event)"
          :hue-of="hueOf"
          @expand="expand(peek.event)"
          @close="peek = null"
          @delete="deleteFromPeek"
        />
      </template>
    </UDrawer>
    <UPopover
      v-else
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
          :range="eventTimeRange(peek.event)"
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
      :calendar-id="browsedCalendar"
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
    background var(--duration-fast) var(--ease-out),
    box-shadow var(--duration-fast) var(--ease-out);
}

.cal-toggle.off {
  color: var(--muted);
}

.cal-toggle.off .cal-swatch {
  background: transparent;
  box-shadow: inset 0 0 0 1.5px oklch(68% 0.15 var(--cal-h));
}

/* Calendar toolbar */
.cal-nav {
  display: flex;
  gap: 2px;
  align-items: center;
}

.cal-step {
  display: inline-flex;
  gap: 2px;
  align-items: center;
  margin-left: auto;
}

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
}

@media (width <= 700px) {
  .cal-panes {
    grid-template-rows: auto auto;
  }
}

.cal-peek {
  padding: 0;
  overflow: hidden;
  border-radius: var(--radius-card);
}

.cal-modes {
  flex: 0 0 auto;
}

.cal-modes .cal-mode-days {
  display: none;
}

@media (width < 700px) {
  .cal-modes .cal-mode-days {
    display: inline-flex;
  }

  .cal-modes .cal-mode-week {
    display: none;
  }

  /* New event is the + in the top bar; the filter keeps its icon and name. */
  .cal-nav .cal-new,
  .cal-nav .calendar-filter-label {
    display: none;
  }
}

.cal-month > .cal-time-grid {
  flex: 1;
  min-height: 0;
}

.cal-title-menu {
  display: none;
}

.cal-month-swipe {
  display: contents;
}

.cal-sheet .cal-card {
  width: 100%;
  border-top: 0;
}

/* Phone: one header row. The title opens the view and calendar choices; swipes page the grid. */
@media (width < 700px) {
  .cal-month > .pane-header {
    gap: 0;
    padding: 6px 8px 4px 4px;
  }

  .cal-month .pane-title > h1,
  .cal-month .pane-subline,
  .cal-nav .calendar-filter-trigger,
  .cal-nav .cal-modes,
  .cal-step > button:not(:nth-child(2)) {
    display: none;
  }

  .cal-title-menu {
    display: inline-flex;
  }

  .cal-title-button {
    font-size: var(--text-title);
    font-weight: 700;
    color: var(--ui-text-highlighted);
  }

  .cal-nav {
    margin-left: auto;
  }

  .adaptive-shell .cal-month .pane-title {
    flex-wrap: nowrap;
    align-items: center;
  }

  .adaptive-shell .cal-month .cal-nav {
    flex: 0 0 auto;
    width: auto;
  }

  .cal-upcoming-list {
    padding-bottom: 96px;
  }
}
</style>
