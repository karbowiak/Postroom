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

const props = defineProps<{ detail?: CalendarEvent | null; search?: string }>()
const route = useRoute()
const router = useRouter()
const request = useRequestFetch()
const { data: session } = useNuxtData<any>('auth-session')
const accountId = session.value?.user?.accountId || ''
const today = todayKey()
const initialDay =
  typeof route.query.start === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(route.query.start)
    ? route.query.start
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
      const response = await request<any>('/api/calendar', {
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
const calendars = computed(() =>
  [...new Set((eventsQuery.data.value?.events || []).map(event => event.calendar))].sort(),
)
const visible = computed(() =>
  (eventsQuery.data.value?.events || []).filter(event => !hidden.value.includes(event.calendar)),
)
type Placed = { event: CalendarEvent; clock: string; continues: boolean }
const byDay = computed(() => {
  const map = new Map<string, Placed[]>()
  for (const event of visible.value) {
    const days = eventDays(event)
    const clock = eventMoment(event.start).clock
    days.forEach((day, index) => {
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
const entityId = computed(() => parseWorkspacePath(route.path)?.entityId)
const active = computed(() =>
  props.detail && props.detail.id === entityId.value
    ? props.detail
    : entityId.value
      ? visible.value.find(event => event.id === entityId.value) || props.detail || null
      : null,
)
const selectedEvents = computed(() => byDay.value.get(selectedDay.value) || [])
const upcoming = computed(() => {
  const seen = new Set<string>()
  const list: Placed[] = []
  for (
    let day = addDays(selectedDay.value, 1);
    day <= grid.value[41]! && list.length < 6;
    day = addDays(day, 1)
  ) {
    for (const item of byDay.value.get(day) || []) {
      if (!item.continues && !seen.has(item.event.id) && list.length < 6) {
        seen.add(item.event.id)
        list.push(item)
      }
    }
  }
  return list
})
const weekNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

watch(
  () => props.detail,
  event => {
    if (event) {
      const day = eventMoment(event.start).day
      selectedDay.value = day
      month.value = day.slice(0, 7)
    }
  },
)
function hue(name: string) {
  return { '--cal-h': calendarHue(name) }
}
function shift(count: number) {
  month.value = addMonths(month.value, count)
  selectedDay.value = selectedDay.value.slice(0, 7) === month.value ? selectedDay.value : `${month.value}-01`
}
function goToday() {
  month.value = today.slice(0, 7)
  selectedDay.value = today
}
function selectDay(day: string) {
  selectedDay.value = day
  if (day.slice(0, 7) !== month.value) month.value = day.slice(0, 7)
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
    return days.length > 1 ? `${shortDay(days[0]!)} – ${shortDay(days[days.length - 1]!)}` : 'All day'
  }
  return start.day === end.day
    ? `${start.clock} – ${end.clock}`
    : `${shortDay(start.day)} ${start.clock} – ${shortDay(end.day)} ${end.clock}`
}
function mapLink(location: string) {
  return `https://www.openstreetmap.org/search?query=${encodeURIComponent(location)}`
}
function onKey(event: KeyboardEvent) {
  if ((event.target as HTMLElement)?.closest('input,textarea,[role=dialog]')) return
  if (event.key === 'ArrowLeft' && event.altKey) shift(-1)
  else if (event.key === 'ArrowRight' && event.altKey) shift(1)
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <div class="cal">
    <section class="cal-main" aria-label="Month">
      <header class="cal-head">
        <h1>{{ monthLabel(month) }}</h1>
        <div class="cal-nav">
          <UButton
            icon="i-lucide-chevron-left"
            variant="ghost"
            color="neutral"
            aria-label="Previous month"
            title="Previous month (Alt+←)"
            @click="shift(-1)"
          />
          <UButton
            variant="soft"
            size="sm"
            :disabled="month === today.slice(0, 7) && selectedDay === today"
            @click="goToday"
            >Today</UButton
          >
          <UButton
            icon="i-lucide-chevron-right"
            variant="ghost"
            color="neutral"
            aria-label="Next month"
            title="Next month (Alt+→)"
            @click="shift(1)"
          />
        </div>
        <UIcon
          v-if="eventsQuery.isPlaceholderData.value"
          name="i-lucide-loader-circle"
          class="animate-spin muted"
        />
        <button
          v-if="search"
          class="search-filter-chip"
          aria-label="Clear search filter"
          @click="clearSearch"
        >
          <UIcon name="i-lucide-search" /><span>{{ search }}</span
          ><UIcon name="i-lucide-x" />
        </button>
        <div class="cal-legend" role="group" aria-label="Calendars">
          <button
            v-for="name in calendars"
            :key="name"
            :class="['cal-legend-item', { off: hidden.includes(name) }]"
            :style="hue(name)"
            :aria-pressed="!hidden.includes(name)"
            :title="hidden.includes(name) ? `Show ${name}` : `Hide ${name}`"
            @click="toggleCalendar(name)"
          >
            <span class="cal-dot" />{{ name }}
          </button>
        </div>
      </header>
      <UAlert
        v-if="eventsQuery.error.value"
        color="error"
        variant="soft"
        description="Could not load events for this month."
        class="mb-3"
      />
      <UAlert
        v-for="warning in eventsQuery.data.value?.warnings || []"
        :key="warning"
        color="warning"
        variant="soft"
        :description="warning"
        class="mb-3"
      />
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
              outside: day.slice(0, 7) !== month,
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
            <span v-if="item.clock" class="cal-chip-time">{{ item.clock }}</span
            ><span class="cal-chip-title">{{ item.event.summary || 'Untitled event' }}</span>
          </button>
          <button v-if="(byDay.get(day)?.length || 0) > 3" class="cal-more" @click="selectDay(day)">
            +{{ byDay.get(day)!.length - 3 }} more
          </button>
          <span class="cal-dots" aria-hidden="true"
            ><span
              v-for="item in (byDay.get(day) || []).slice(0, 4)"
              :key="item.event.id"
              class="cal-dot"
              :style="hue(item.event.calendar)"
          /></span>
        </div>
      </div>
    </section>

    <aside class="cal-side" :aria-label="active ? 'Event' : 'Day agenda'">
      <article v-if="active" :key="active.id" class="cal-event" :style="hue(active.calendar)">
        <div class="cal-event-band" />
        <div class="cal-event-body">
          <div class="cal-event-top">
            <span class="cal-pill"><span class="cal-dot" />{{ active.calendar }}</span
            ><UButton
              icon="i-lucide-x"
              variant="ghost"
              color="neutral"
              size="sm"
              aria-label="Close event"
              @click="selectDay(eventMoment(active.start).day)"
            />
          </div>
          <h2>{{ active.summary || 'Untitled event' }}</h2>
          <dl class="cal-facts">
            <dt><UIcon name="i-lucide-calendar-days" /></dt>
            <dd>
              <strong>{{ dayLabel(eventMoment(active.start).day) }}</strong
              ><span
                >{{ timeRange(active)
                }}<template v-if="eventDuration(active) && !active.allDay">
                  · {{ eventDuration(active) }}</template
                ></span
              >
            </dd>
            <template v-if="active.location"
              ><dt><UIcon name="i-lucide-map-pin" /></dt>
              <dd>
                <strong>{{ active.location }}</strong
                ><a :href="mapLink(active.location)" target="_blank" rel="noopener noreferrer"
                  >Open in map <UIcon name="i-lucide-arrow-up-right"
                /></a></dd
            ></template>
            <template v-if="!active.allDay"
              ><dt><UIcon name="i-lucide-globe" /></dt>
              <dd>
                <span>{{ active.floating ? 'Floating time' : active.timezone }}</span>
              </dd></template
            >
          </dl>
          <p v-if="active.description" class="cal-event-description">{{ active.description }}</p>
        </div>
      </article>

      <template v-else>
        <header class="cal-agenda-head">
          <span class="cal-agenda-date">{{ Number(selectedDay.slice(8, 10)) }}</span>
          <div>
            <strong>{{ weekdayOf(selectedDay) }}</strong
            ><span class="muted">{{
              selectedDay === today ? 'Today' : dayLabel(selectedDay).split(' ').slice(1).join(' ')
            }}</span>
          </div>
        </header>
        <ol v-if="selectedEvents.length" class="cal-agenda">
          <li v-for="item in selectedEvents" :key="item.event.id">
            <button class="cal-agenda-item" :style="hue(item.event.calendar)" @click="open(item.event)">
              <span class="cal-agenda-time">{{ item.clock || (item.continues ? 'Cont.' : 'All day') }}</span>
              <span class="cal-agenda-copy"
                ><strong>{{ item.event.summary || 'Untitled event' }}</strong
                ><span v-if="item.event.location"
                  ><UIcon name="i-lucide-map-pin" />{{ item.event.location }}</span
                ><span v-else>{{ item.event.calendar }}</span></span
              >
            </button>
          </li>
        </ol>
        <div v-else class="cal-agenda-empty">
          <UIcon name="i-lucide-coffee" />
          <p>
            {{
              eventsQuery.isPending.value || eventsQuery.isPlaceholderData.value
                ? 'Loading…'
                : 'Nothing scheduled'
            }}
          </p>
        </div>
        <template v-if="upcoming.length">
          <h3 class="cal-side-label">Coming up</h3>
          <ol class="cal-agenda compact">
            <li v-for="item in upcoming" :key="item.event.id">
              <button class="cal-agenda-item" :style="hue(item.event.calendar)" @click="open(item.event)">
                <span class="cal-agenda-time">{{ shortDay(eventMoment(item.event.start).day) }}</span>
                <span class="cal-agenda-copy"
                  ><strong>{{ item.event.summary || 'Untitled event' }}</strong
                  ><span>{{ item.clock || 'All day' }}</span></span
                >
              </button>
            </li>
          </ol>
        </template>
      </template>
    </aside>
  </div>
</template>

<style>
.main-content:has(> .cal) {
  padding: 18px 22px 22px;
}
.cal {
  --cal-h: 160;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 340px;
  gap: 20px;
  min-height: 100%;
}
.cal-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.cal-head {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.cal-head h1 {
  font-size: 24px;
  min-width: 190px;
  margin: 0;
}
.cal-nav {
  display: flex;
  align-items: center;
  gap: 4px;
}
.cal-legend {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-left: auto;
}
.cal-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border: 1px solid var(--line);
  border-radius: 999px;
  font-size: 11px;
  color: var(--ui-text);
  background: var(--card);
  cursor: pointer;
  transition:
    opacity 0.15s,
    background 0.15s;
}
.cal-legend-item:hover {
  border-color: oklch(0.7 0.14 var(--cal-h) / 0.6);
}
.cal-legend-item.off {
  opacity: 0.45;
}
.cal-legend-item.off .cal-dot {
  background: transparent;
  box-shadow: inset 0 0 0 1.5px oklch(0.68 0.15 var(--cal-h));
}
.cal-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: oklch(0.68 0.15 var(--cal-h));
}
.cal-weekdays,
.cal-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
}
.cal-weekdays span {
  padding: 0 10px 8px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}
.cal-grid {
  flex: 1;
  grid-auto-rows: minmax(112px, 1fr);
  border: 1px solid var(--line);
  border-radius: 14px;
  overflow: hidden;
  background: var(--card);
  box-shadow: var(--card-shadow);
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
  border-right: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  cursor: pointer;
  transition: background 0.12s;
}
.cal-day:nth-child(7n) {
  border-right: 0;
}
.cal-day:nth-last-child(-n + 7) {
  border-bottom: 0;
}
.cal-day:hover {
  background: var(--subtle);
}
.cal-day.weekend {
  background: color-mix(in oklab, var(--subtle) 45%, transparent);
}
.cal-day.outside {
  background: color-mix(in oklab, var(--ui-bg-muted) 70%, transparent);
}
.cal-day.outside > *:not(.cal-day-number) {
  opacity: 0.55;
}
.cal-day.selected {
  background: var(--grad-soft), var(--active);
  box-shadow: inset 0 0 0 1px rgb(52 211 153 / 0.35);
}
.cal-day-number {
  align-self: flex-start;
  min-width: 26px;
  height: 26px;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
  cursor: pointer;
}
.cal-day.outside .cal-day-number,
.cal-day.past:not(.today) .cal-day-number {
  color: var(--muted);
  font-weight: 500;
}
.cal-day-number:hover {
  background: var(--subtle);
}
.cal-day.today .cal-day-number {
  background: var(--grad);
  color: #04261a;
  box-shadow: 0 3px 12px -3px var(--glow);
}
.cal-chip {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  min-width: 0;
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 11px;
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
  color: var(--ui-text-highlighted);
  transition:
    background 0.12s,
    transform 0.12s;
}
.cal-chip:hover {
  background: oklch(0.68 0.15 var(--cal-h) / 0.16);
}
.cal-chip::before {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: oklch(0.68 0.15 var(--cal-h));
}
.cal-chip.all-day {
  background: oklch(0.68 0.15 var(--cal-h) / 0.2);
  box-shadow: inset 3px 0 0 oklch(0.68 0.15 var(--cal-h));
}
.cal-chip.all-day::before {
  display: none;
}
.cal-chip.active {
  background: oklch(0.68 0.15 var(--cal-h) / 0.32);
  box-shadow: inset 0 0 0 1px oklch(0.7 0.15 var(--cal-h));
}
.cal-chip-time {
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  flex-shrink: 0;
}
.cal-chip-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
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
.cal-dots {
  display: none;
}

.cal-side {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}
.cal-event {
  position: relative;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--card);
  box-shadow: var(--card-shadow);
  animation: postroom-rise 0.22s ease-out both;
}
.cal-event-band {
  height: 74px;
  background:
    radial-gradient(120% 140% at 0% 0%, oklch(0.72 0.15 var(--cal-h) / 0.55), transparent 60%),
    radial-gradient(120% 140% at 100% 0%, oklch(0.66 0.14 calc(var(--cal-h) + 50) / 0.4), transparent 65%);
}
.cal-event-body {
  padding: 0 20px 22px;
  margin-top: -34px;
  position: relative;
}
.cal-event-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.cal-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--card);
  border: 1px solid var(--line);
  font-size: 11px;
  font-weight: 600;
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
}
.cal-event h2 {
  margin: 16px 0 18px;
  font-size: 20px;
  font-weight: 650;
  line-height: 1.3;
  letter-spacing: -0.02em;
  color: var(--ui-text-highlighted);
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
  border-radius: 9px;
  background: oklch(0.68 0.15 var(--cal-h) / 0.14);
  color: oklch(0.7 0.14 var(--cal-h));
}
.cal-facts dd {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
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
  align-items: center;
  gap: 3px;
  color: var(--accent);
  width: fit-content;
}
.cal-facts a:hover {
  text-decoration: underline;
}
.cal-event-description {
  margin-top: 20px;
  padding-top: 18px;
  border-top: 1px solid var(--line);
  font-size: 13px;
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 40dvh;
  overflow-y: auto;
}

.cal-agenda-head {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 16px 18px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--card);
  box-shadow: var(--card-shadow);
}
.cal-agenda-date {
  display: grid;
  place-items: center;
  width: 52px;
  height: 52px;
  border-radius: 14px;
  background: var(--grad);
  color: #04261a;
  font-size: 24px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  box-shadow: 0 8px 20px -10px var(--glow);
}
.cal-agenda-head div {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cal-agenda-head strong {
  font-size: 16px;
  color: var(--ui-text-highlighted);
}
.cal-agenda-head .muted {
  font-size: 12px;
}
.cal-agenda {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cal-agenda-item {
  display: flex;
  align-items: stretch;
  gap: 12px;
  width: 100%;
  padding: 10px 12px;
  border-radius: 11px;
  text-align: left;
  cursor: pointer;
  background: var(--card);
  border: 1px solid var(--line);
  transition:
    border-color 0.15s,
    transform 0.15s;
}
.cal-agenda-item:hover {
  border-color: oklch(0.7 0.14 var(--cal-h) / 0.55);
  transform: translateX(2px);
}
.cal-agenda-time {
  flex: 0 0 50px;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  padding-top: 1px;
}
.cal-agenda-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding-left: 12px;
  border-left: 3px solid oklch(0.68 0.15 var(--cal-h));
}
.cal-agenda-copy strong {
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cal-agenda-copy span {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cal-agenda.compact .cal-agenda-item {
  padding: 8px 10px;
}
.cal-agenda-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 28px 12px;
  border: 1px dashed var(--line);
  border-radius: 14px;
  color: var(--muted);
  font-size: 13px;
}
.cal-agenda-empty .iconify {
  width: 22px;
  height: 22px;
  color: var(--accent);
}
.cal-side-label {
  margin-top: 8px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}

@media (max-width: 1100px) {
  .cal {
    grid-template-columns: 1fr;
  }
  .cal-grid {
    grid-auto-rows: minmax(92px, 1fr);
  }
}
@media (max-width: 700px) {
  .main-content:has(> .cal) {
    padding: 14px 12px;
  }
  .cal-head h1 {
    font-size: 20px;
    min-width: 0;
    flex: 1;
  }
  .cal-legend {
    margin-left: 0;
    width: 100%;
  }
  .cal-weekdays span {
    padding: 0 0 6px;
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
