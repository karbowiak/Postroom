<script setup lang="ts">
import { useLongPress } from '~/composables/useLongPress'
import { computed } from 'vue'
import {
  dayLabel,
  eventDays,
  eventMoment,
  eventTimeRange,
  isoWeek,
  weekdayOf,
  type CalendarEvent,
  type PlacedCalendarEvent,
} from '~/utils/calendar'

const props = defineProps<{
  grid: string[]
  month: string
  today: string
  selectedDay: string
  events: CalendarEvent[]
  byDay: ReadonlyMap<string, PlacedCalendarEvent[]>
  busy?: boolean
  activeId?: string
  openId?: string
  hue: (event: CalendarEvent) => { '--cal-h': number }
  writable: (event: CalendarEvent) => boolean
}>()
const emit = defineEmits<{
  select: [day: string]
  peek: [event: CalendarEvent, origin: MouseEvent]
  open: [event: CalendarEvent]
  create: [day: string]
  drag: [origin: DragEvent, event: CalendarEvent]
}>()
/** A finger held on a day creates an event on it, as a double-click does. */
const press = useLongPress()
const weekNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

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
const multiDay = computed(() => props.events.filter(event => eventDays(event).length > 1))
function weekBars(week: number): Bar[] {
  const days = props.grid.slice(week * 7, week * 7 + 7)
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
const multiDayIds = computed(() => new Set(multiDay.value.map(event => event.id)))
/** Single-day events shown as chips; multi-day ones are drawn as bars instead. */
function chips(day: string) {
  return (props.byDay.get(day) || []).filter(item => !multiDayIds.value.has(item.event.id))
}
function chipLimit(index: number) {
  return Math.max(1, 3 - (lanesByWeek.value[Math.floor(index / 7)] || 0))
}
</script>

<template>
  <div class="cal-weekdays" aria-hidden="true">
    <span v-for="name in weekNames" :key="name">{{ name }}</span>
  </div>
  <div :class="['cal-grid', { busy: busy }]">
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
      @click.self="emit('select', day)"
      @dblclick.self="emit('create', day)"
      @pointerdown="press.start($event, () => emit('create', day))"
      @pointermove="press.move"
      @pointerup="press.cancel"
      @pointercancel="press.cancel"
    >
      <div class="cal-day-head" @click.self="emit('select', day)" @dblclick.self="emit('create', day)">
        <span v-if="index % 7 === 0" class="cal-week-number" :title="`Week ${isoWeek(day)}`">{{
          isoWeek(day)
        }}</span>
        <button
          class="cal-day-number"
          :aria-label="`${dayLabel(day)}, ${byDay.get(day)?.length || 0} events`"
          :aria-pressed="day === selectedDay"
          @click="emit('select', day)"
          @dblclick="emit('create', day)"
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
            active: activeId === item.event.id || openId === item.event.id,
          },
        ]"
        :style="hue(item.event)"
        :title="`${item.event.summary || 'Untitled event'} · ${eventTimeRange(item.event)}`"
        :data-event-id="item.event.id"
        :draggable="writable(item.event)"
        @click="emit('peek', item.event, $event)"
        @dblclick.stop="emit('open', item.event)"
        @dragstart="emit('drag', $event, item.event)"
      >
        <span class="cal-chip-title">{{ item.event.summary || 'Untitled event' }}</span>
        <span v-if="item.clock" class="cal-chip-time">{{ item.clock }}</span>
      </button>
      <button v-if="chips(day).length > chipLimit(index)" class="cal-more" @click="emit('select', day)">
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
          active: activeId === bar.event.id,
        },
      ]"
      :style="{
        ...hue(bar.event),
        gridRow: bar.week + 1,
        gridColumn: `${bar.column + 1} / span ${bar.span}`,
        marginTop: `${32 + bar.lane * 21}px`,
      }"
      :title="`${bar.event.summary || 'Untitled event'} · ${eventTimeRange(bar.event)}`"
      :data-event-id="bar.event.id"
      :draggable="writable(bar.event)"
      @click="emit('peek', bar.event, $event)"
      @dblclick.stop="emit('open', bar.event)"
      @dragstart="emit('drag', $event, bar.event)"
    >
      <span class="cal-chip-title">{{ bar.event.summary || 'Untitled event' }}</span>
      <span v-if="!bar.event.allDay && !bar.startsBefore" class="cal-chip-time">{{
        eventMoment(bar.event.start).clock
      }}</span>
    </button>
  </div>
</template>

<style>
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
  font-size: var(--text-tiny);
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
  transition: opacity var(--duration-base);
}

.cal-grid.busy {
  opacity: 0.6;
}

.cal-day {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 6px 6px 8px;
  cursor: pointer;
  border-right: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  transition: background var(--duration-fast);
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
  font-size: var(--text-meta);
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
  gap: 4px;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-width: 0;
  padding: 2px 6px 2px 8px;
  font-size: var(--text-label);
  line-height: 1.45;
  color: var(--ui-text-highlighted);
  text-align: left;
  cursor: pointer;
  border-radius: 5px;
  box-shadow: inset 3px 0 0 oklch(68% 0.15 var(--cal-h));
  transition: background var(--duration-fast);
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
  font-size: var(--text-tiny);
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
  font-size: var(--text-tiny);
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

@media (width <= 700px) {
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
    gap: 4px;
  }

  .cal-dots .cal-dot {
    width: 5px;
    height: 5px;
  }
}

/* Day cells: week number on the left of each week, the date on the right (after Apple Calendar). */
.cal-day-head {
  display: flex;
  align-items: center;
  min-height: 26px;
}

.cal-week-number {
  font-size: var(--text-tiny);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  opacity: 0.7;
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
  font-size: var(--text-label);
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
</style>
