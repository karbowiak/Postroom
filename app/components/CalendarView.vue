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
  eventDuration,
  calendarHue,
} from '~/utils/calendar'
import { parseWorkspacePath } from '~/utils/workspace-routes'

type Placed = { event: CalendarEvent; clock: string; continues: boolean }

const props = defineProps<{ detail?: CalendarEvent | null; search?: string }>()
const route = useRoute()
const router = useRouter()
const request = useRequestFetch()
const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
const accountId = session.value?.user?.accountId || ''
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
const hidden = ref<string[]>([])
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
      const response = await request<{
        events: CalendarEvent[]
        warnings?: string[]
        nextOffset: number | null
      }>('/api/calendar', { query: { ...range.value, query: props.search || undefined, limit: 200, offset } })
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

const allEvents = computed(() => eventsQuery.data.value?.events || [])
const visible = computed(() => allEvents.value.filter(event => !hidden.value.includes(event.calendar)))
const calendars = computed(() => {
  const counts = new Map<string, number>()
  for (const event of allEvents.value) {
    const inMonth = eventDays(event).some(day => day.startsWith(month.value))
    counts.set(event.calendar, (counts.get(event.calendar) || 0) + (inMonth ? 1 : 0))
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => ({ name, count }))
})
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
const monthTotal = computed(
  () =>
    new Set(
      grid.value
        .filter(day => day.startsWith(month.value))
        .flatMap(day => (byDay.value.get(day) || []).map(item => item.event.id)),
    ).size,
)
const entityId = computed(() => parseWorkspacePath(route.path)?.entityId)
const active = computed(() => {
  if (!entityId.value) return null
  if (props.detail?.id === entityId.value) return props.detail
  return visible.value.find(event => event.id === entityId.value) || props.detail || null
})
const selectedEvents = computed(() => byDay.value.get(selectedDay.value) || [])
const comingUp = computed(() => {
  const seen = new Set<string>()
  const list: Placed[] = []
  for (
    let day = today < grid.value[0]! ? grid.value[0]! : today;
    day <= grid.value[41]!;
    day = addDays(day, 1)
  ) {
    for (const item of byDay.value.get(day) || []) {
      if (item.continues || seen.has(item.event.id)) continue
      seen.add(item.event.id)
      list.push(item)
      if (list.length === 5) return list
    }
  }
  return list
})

watch(
  () => props.detail,
  event => {
    if (!event) return
    const day = eventMoment(event.start).day
    selectedDay.value = day
    month.value = day.slice(0, 7)
  },
)

// Links such as the spotlight's "Today" set ?start= while the calendar may already be open.
watch(
  () => route.query.start,
  value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return
    selectedDay.value = value
    month.value = value.slice(0, 7)
  },
)
function hue(name: string) {
  return { '--cal-h': calendarHue(name) }
}
function shift(count: number) {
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
  if (entityId.value) void router.push('/calendar')
}
function open(event: CalendarEvent) {
  void router.push(`/calendar/${encodeURIComponent(event.id)}`)
}
function toggleCalendar(name: string) {
  hidden.value = hidden.value.includes(name)
    ? hidden.value.filter(item => item !== name)
    : [...hidden.value, name]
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
function mapLink(location: string) {
  return `https://www.openstreetmap.org/search?query=${encodeURIComponent(location)}`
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
  <div class="pane-view">
    <aside class="side-nav" aria-label="Calendars">
      <div class="side-nav-heading">
        <h2>Calendars</h2>
        <span>{{ monthLabel(month) }}</span>
      </div>
      <button
        v-for="calendar in calendars"
        :key="calendar.name"
        :class="['side-nav-item', 'cal-toggle', { off: hidden.includes(calendar.name) }]"
        :style="hue(calendar.name)"
        :aria-pressed="!hidden.includes(calendar.name)"
        :title="hidden.includes(calendar.name) ? `Show ${calendar.name}` : `Hide ${calendar.name}`"
        @click="toggleCalendar(calendar.name)"
      >
        <span class="cal-swatch" aria-hidden="true" />
        <span class="side-nav-name">{{ calendar.name }}</span>
        <span class="side-nav-count">{{ calendar.count }}</span>
      </button>
      <p v-if="!calendars.length && !eventsQuery.isPending.value" class="side-nav-section">
        No events this month
      </p>

      <template v-if="comingUp.length">
        <p class="side-nav-section">Coming up</p>
        <button
          v-for="item in comingUp"
          :key="item.event.id"
          class="side-nav-item cal-upcoming"
          :style="hue(item.event.calendar)"
          @click="open(item.event)"
        >
          <span class="cal-upcoming-date">{{ shortDay(eventMoment(item.event.start).day) }}</span>
          <span class="cal-upcoming-copy">
            <strong>{{ item.event.summary || 'Untitled event' }}</strong>
            <span>{{ item.clock || 'All day' }}</span>
          </span>
        </button>
      </template>
    </aside>

    <div class="pane-layout cal-panes">
      <section class="pane cal-month" aria-label="Month">
        <header class="pane-header">
          <div class="pane-title">
            <h1>{{ monthLabel(month) }}</h1>
            <div class="cal-nav">
              <UIcon
                v-if="eventsQuery.isPlaceholderData.value"
                name="i-lucide-loader-circle"
                class="animate-spin muted"
              />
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
              {{ eventsQuery.isPending.value ? 'Loading…' : `${monthTotal} events this month` }}
            </span>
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

        <div class="cal-weekdays" aria-hidden="true">
          <span v-for="name in weekNames" :key="name">{{ name }}</span>
        </div>
        <div :class="['cal-grid', { busy: eventsQuery.isPlaceholderData.value }]">
          <div
            v-for="day in grid"
            :key="day"
            :class="[
              'cal-day',
              {
                outside: !day.startsWith(month),
                today: day === today,
                selected: day === selectedDay,
                weekend: ['Saturday', 'Sunday'].includes(weekdayOf(day)),
                past: day < today,
              },
            ]"
            @click.self="selectDay(day)"
          >
            <button
              class="cal-day-number"
              :aria-label="`${dayLabel(day)}, ${byDay.get(day)?.length || 0} events`"
              :aria-pressed="day === selectedDay"
              @click="selectDay(day)"
            >
              {{ Number(day.slice(8, 10)) }}
            </button>
            <button
              v-for="item in (byDay.get(day) || []).slice(0, 3)"
              :key="item.event.id"
              :class="['cal-chip', { 'all-day': !item.clock, active: active?.id === item.event.id }]"
              :style="hue(item.event.calendar)"
              :title="`${item.event.summary || 'Untitled event'} · ${timeRange(item.event)}`"
              @click="open(item.event)"
            >
              <span v-if="item.clock" class="cal-chip-time">{{ item.clock }}</span>
              <span class="cal-chip-title">{{ item.event.summary || 'Untitled event' }}</span>
            </button>
            <button v-if="(byDay.get(day)?.length || 0) > 3" class="cal-more" @click="selectDay(day)">
              +{{ byDay.get(day)!.length - 3 }} more
            </button>
            <span class="cal-dots" aria-hidden="true">
              <span
                v-for="item in (byDay.get(day) || []).slice(0, 4)"
                :key="item.event.id"
                class="cal-dot"
                :style="hue(item.event.calendar)"
              />
            </span>
          </div>
        </div>
      </section>

      <section
        v-if="active"
        :key="active.id"
        class="pane cal-detail"
        :style="hue(active.calendar)"
        aria-label="Event"
      >
        <div class="pane-toolbar">
          <span class="cal-pill"><span class="cal-dot" />{{ active.calendar }}</span>
          <span class="toolbar-spacer" />
          <UButton
            icon="i-lucide-x"
            variant="ghost"
            color="neutral"
            size="sm"
            aria-label="Close event"
            @click="selectDay(eventMoment(active.start).day)"
          />
        </div>
        <article class="pane-scroll">
          <div class="cal-event-band" />
          <div class="cal-event-body">
            <h2>{{ active.summary || 'Untitled event' }}</h2>
            <dl class="cal-facts">
              <dt><UIcon name="i-lucide-calendar-days" /></dt>
              <dd>
                <strong>{{ dayLabel(eventMoment(active.start).day) }}</strong>
                <span>
                  {{ timeRange(active) }}
                  <template v-if="eventDuration(active) && !active.allDay">
                    · {{ eventDuration(active) }}</template
                  >
                </span>
              </dd>
              <template v-if="active.location">
                <dt><UIcon name="i-lucide-map-pin" /></dt>
                <dd>
                  <strong>{{ active.location }}</strong>
                  <a :href="mapLink(active.location)" target="_blank" rel="noopener noreferrer">
                    Open in map <UIcon name="i-lucide-arrow-up-right" />
                  </a>
                </dd>
              </template>
              <template v-if="!active.allDay">
                <dt><UIcon name="i-lucide-globe" /></dt>
                <dd>
                  <span>{{ active.floating ? 'Floating time' : active.timezone }}</span>
                </dd>
              </template>
            </dl>
            <p v-if="active.description" class="cal-event-description">{{ active.description }}</p>
          </div>
        </article>
      </section>

      <section v-else class="pane cal-detail" aria-label="Day agenda">
        <header class="pane-header cal-agenda-head">
          <span class="cal-agenda-date">{{ Number(selectedDay.slice(8, 10)) }}</span>
          <div>
            <h2>{{ weekdayOf(selectedDay) }}</h2>
            <span>{{
              selectedDay === today ? 'Today' : dayLabel(selectedDay).split(' ').slice(1).join(' ')
            }}</span>
          </div>
        </header>
        <ol v-if="selectedEvents.length" class="pane-scroll cal-agenda">
          <li v-for="item in selectedEvents" :key="item.event.id">
            <button
              class="list-row cal-agenda-item"
              :style="hue(item.event.calendar)"
              @click="open(item.event)"
            >
              <span class="cal-agenda-time">{{ item.clock || (item.continues ? 'Cont.' : 'All day') }}</span>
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
        <div v-else class="pane-empty">
          <UIcon name="i-lucide-coffee" />
          <h2>{{ eventsQuery.isPending.value ? 'Loading…' : 'Nothing scheduled' }}</h2>
          <p>Pick another day in the month to see its agenda.</p>
        </div>
      </section>
    </div>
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

.cal-upcoming {
  align-items: flex-start;
}

.cal-upcoming-date {
  flex: 0 0 44px;
  padding-top: 1px;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.cal-upcoming-copy {
  display: grid;
  gap: 1px;
  min-width: 0;
  padding-left: 9px;
  border-left: 2px solid oklch(68% 0.15 var(--cal-h));
}

.cal-upcoming-copy strong {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.cal-upcoming-copy span {
  font-size: 11px;
  color: var(--muted);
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

.cal-day:nth-child(7n) {
  border-right: 0;
}

.cal-day:nth-last-child(-n + 7) {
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
  align-self: flex-start;
  min-width: 26px;
  height: 26px;
  padding: 0 6px;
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
  width: 100%;
  min-width: 0;
  padding: 2px 6px;
  font-size: 11px;
  line-height: 1.45;
  color: var(--ui-text-highlighted);
  text-align: left;
  cursor: pointer;
  border-radius: 5px;
  transition: background 0.12s;
}

.cal-chip:hover {
  background: oklch(68% 0.15 var(--cal-h) / 16%);
}

.cal-chip::before {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  content: '';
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
.cal-pill {
  display: inline-flex;
  gap: 7px;
  align-items: center;
  padding: 3px 10px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--line);
  border-radius: 999px;
}

.cal-event-band {
  height: 64px;
  background:
    radial-gradient(120% 140% at 0% 0%, oklch(72% 0.15 var(--cal-h) / 50%), transparent 60%),
    radial-gradient(120% 140% at 100% 0%, oklch(66% 0.14 calc(var(--cal-h) + 50) / 35%), transparent 65%);
}

.cal-event-body {
  padding: 0 20px 24px;
  margin-top: -28px;
}

.cal-event-body h2 {
  margin: 0 0 18px;
  font-size: 20px;
  font-weight: 650;
  line-height: 1.3;
  color: var(--ui-text-highlighted);
  letter-spacing: -0.02em;
  overflow-wrap: anywhere;
}

.cal-facts {
  display: grid;
  grid-template-columns: 32px 1fr;
  gap: 14px 10px;
}

.cal-facts dt {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  color: oklch(70% 0.14 var(--cal-h));
  background: oklch(68% 0.15 var(--cal-h) / 14%);
  border-radius: 9px;
}

.cal-facts dd {
  display: flex;
  flex-direction: column;
  gap: 2px;
  justify-content: center;
  min-width: 0;
  font-size: 12px;
  color: var(--muted);
  overflow-wrap: anywhere;
}

.cal-facts dd strong {
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
}

.cal-facts a {
  display: inline-flex;
  gap: 3px;
  align-items: center;
  width: fit-content;
  color: var(--accent);
}

.cal-facts a:hover {
  text-decoration: underline;
}

.cal-event-description {
  padding-top: 18px;
  margin-top: 20px;
  font-family: var(--reading-font);
  font-size: 13px;
  line-height: 1.7;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  border-top: 1px solid var(--line);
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
</style>
