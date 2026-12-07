<script setup lang="ts">
import { useLongPress } from '~/composables/useLongPress'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { type CalendarEvent, calendarHue, eventMoment, isoWeek, shortDay, weekdayOf } from '~/utils/calendar'
import {
  type PlacedSegment,
  allDayBars,
  clockLabel,
  clockMinutes,
  dayMinutes,
  daySegments,
} from '~/utils/calendar-layout'

const hourHeight = 48
const props = defineProps<{
  days: string[]
  events: CalendarEvent[]
  today: string
  activeId?: string | null
  /** Each event's calendar colour; without it, a hue derived from the calendar name. */
  hueOf?: (event: CalendarEvent) => number
}>()
const hueOf = (event: CalendarEvent) => props.hueOf?.(event) ?? calendarHue(event.calendar)
const emit = defineEmits<{
  peek: [event: CalendarEvent, origin: MouseEvent]
  open: [event: CalendarEvent]
  create: [day: string, time?: string]
  context: [target: { event?: CalendarEvent; day?: string; time?: string }]
}>()

const body = ref<HTMLElement | null>(null)
const nowMinutes = ref(0)
let timer: ReturnType<typeof setInterval> | undefined

const hours = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`)
const bars = computed(() => allDayBars(props.events, props.days))
const barLanes = computed(() => bars.value.reduce((max, bar) => Math.max(max, bar.lane + 1), 0))
const columns = computed(() =>
  props.days.map(day => ({
    day,
    weekend: [0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()),
    segments: daySegments(props.events, day, props.days),
  })),
)
const gridStyle = computed(() => ({ '--cols': props.days.length }))

function readNow() {
  const clock = eventMoment(new Date().toISOString()).clock
  nowMinutes.value = clockMinutes(clock)
}
onMounted(() => {
  readNow()
  timer = setInterval(readNow, 60_000)
  if (body.value) {
    const target = props.days.includes(props.today) && nowMinutes.value < 420 ? nowMinutes.value - 60 : 450
    body.value.scrollTop = Math.max(0, (Math.min(target, 1200) / 60) * hourHeight)
  }
})
onBeforeUnmount(() => clearInterval(timer))

function segmentStyle(segment: PlacedSegment, hue: number) {
  const height = Math.max(((segment.end - segment.start) / 60) * hourHeight - 1, 20)
  return {
    '--cal-h': hue,
    top: `${(segment.start / 60) * hourHeight}px`,
    height: `${height}px`,
    left: `calc(${(segment.col / segment.cols) * 100}% + 1px)`,
    width: `calc(${100 / segment.cols}% - 3px)`,
  }
}
function timeRange(segment: PlacedSegment) {
  return `${clockLabel(segment.start)} - ${clockLabel(segment.end)}`
}
function label(event: CalendarEvent, range = '') {
  return [event.summary || 'Untitled event', range || 'All day'].join(', ')
}
function slotTime(event: MouseEvent) {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const minutes = Math.floor(((event.clientY - rect.top) / hourHeight) * 2) * 30
  return clockLabel(Math.min(Math.max(minutes, 0), dayMinutes - 30))
}
/** A finger held on an empty slot creates an event there, as a double-click does. */
const press = useLongPress()
function pressSlot(event: PointerEvent, day: string) {
  const time = slotTime(event)
  press.start(event, () => emit('create', day, time))
}
function onSlot(event: MouseEvent, day: string, kind: 'create' | 'context') {
  const time = slotTime(event)
  if (kind === 'create') emit('create', day, time)
  else emit('context', { day, time })
}
</script>

<template>
  <div :class="['tg', { 'multi-day': days.length > 1, 'full-week': days.length > 3 }]" :style="gridStyle">
    <div class="tg-head">
      <div class="tg-gutter tg-week">{{ days.length > 1 ? `W${isoWeek(days[0]!)}` : '' }}</div>
      <div
        v-for="column in columns"
        :key="column.day"
        class="tg-heading"
        :class="{ today: column.day === today }"
      >
        <span class="tg-weekday">{{ weekdayOf(column.day).slice(0, 3) }}</span>
        <span class="tg-date" :title="shortDay(column.day)">{{ Number(column.day.slice(8, 10)) }}</span>
      </div>
    </div>
    <div v-if="barLanes" class="tg-allday">
      <div class="tg-gutter tg-allday-label">all-day</div>
      <div class="tg-allday-grid" :style="{ '--lanes': barLanes }">
        <div
          v-for="column in columns"
          :key="column.day"
          class="tg-allday-cell"
          :class="{ weekend: column.weekend, today: column.day === today }"
          :data-day="column.day"
          @dblclick="emit('create', column.day)"
          @contextmenu.prevent="emit('context', { day: column.day })"
        />
        <button
          v-for="bar in bars"
          :key="`${bar.event.id}-${bar.from}`"
          type="button"
          class="tg-bar"
          :class="{ active: bar.event.id === activeId, 'clip-start': bar.clipStart, 'clip-end': bar.clipEnd }"
          :style="{
            '--cal-h': hueOf(bar.event),
            gridColumn: `${bar.from + 1} / span ${bar.span}`,
            gridRow: bar.lane + 1,
          }"
          :data-event-id="bar.event.id"
          :aria-label="label(bar.event)"
          @click.stop="emit('peek', bar.event, $event)"
          @dblclick.stop="emit('open', bar.event)"
          @contextmenu.prevent.stop="emit('context', { event: bar.event })"
        >
          <span class="tg-title">{{ bar.event.summary || 'Untitled event' }}</span>
        </button>
      </div>
    </div>
    <div ref="body" class="tg-body">
      <div class="tg-canvas" :style="{ height: `${hourHeight * 24}px` }">
        <div class="tg-gutter tg-hours">
          <span
            v-for="(hour, index) in hours"
            :key="hour"
            class="tg-hour"
            :style="{ top: `${index * hourHeight}px` }"
          >
            {{ index ? hour : '' }}
          </span>
        </div>
        <div class="tg-columns">
          <div
            v-for="column in columns"
            :key="column.day"
            class="tg-col"
            :class="{ weekend: column.weekend, today: column.day === today }"
            :data-day="column.day"
            :data-time="'00:00'"
            @dblclick="onSlot($event, column.day, 'create')"
            @contextmenu.prevent="onSlot($event, column.day, 'context')"
            @pointerdown.self="pressSlot($event, column.day)"
            @pointermove="press.move"
            @pointerup="press.cancel"
            @pointercancel="press.cancel"
          >
            <button
              v-for="segment in column.segments"
              :key="`${segment.event.id}-${segment.start}`"
              type="button"
              class="tg-event"
              :class="{ active: segment.event.id === activeId }"
              :style="segmentStyle(segment, hueOf(segment.event))"
              :data-event-id="segment.event.id"
              :aria-label="label(segment.event, timeRange(segment))"
              @click.stop="emit('peek', segment.event, $event)"
              @dblclick.stop="emit('open', segment.event)"
              @contextmenu.prevent.stop="emit('context', { event: segment.event })"
            >
              <span class="tg-title">{{ segment.event.summary || 'Untitled event' }}</span>
              <span class="tg-time">{{ timeRange(segment) }}</span>
              <span v-if="segment.event.location" class="tg-loc">{{ segment.event.location }}</span>
            </button>
            <div
              v-if="column.day === today"
              class="tg-now"
              :style="{ top: `${(nowMinutes / 60) * hourHeight}px` }"
            />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tg {
  --gutter: 48px;

  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

/* Keep all seven days readable; the header and body pan together on a phone. */
@media (width < 700px) {
  .tg.full-week {
    overflow-x: auto;
    overscroll-behavior-x: contain;
  }

  .tg.full-week > .tg-head,
  .tg.full-week > .tg-allday,
  .tg.full-week > .tg-body {
    min-width: 608px;
  }
}

.tg-head,
.tg-allday {
  display: flex;
  flex-shrink: 0;
  border-bottom: 1px solid var(--line);
}

.tg-gutter {
  flex: 0 0 var(--gutter);
  width: var(--gutter);
}

.tg-week,
.tg-allday-label {
  padding: 8px 4px;
  font-size: var(--text-tiny);
  font-weight: 600;
  color: var(--muted);
  text-align: center;
}

.tg-heading {
  display: flex;
  flex: 1;
  gap: 6px;
  align-items: center;
  justify-content: center;
  min-width: 0;
  padding: 6px 2px;
  border-left: 1px solid var(--line);
}

.tg-weekday {
  font-size: var(--text-label);
  font-weight: 500;
  color: var(--muted);
  text-transform: uppercase;
}

.tg-date {
  display: inline-grid;
  place-items: center;
  min-width: 26px;
  height: 26px;
  padding: 0 6px;
  font-size: var(--text-small);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
  border-radius: 999px;
}

.tg-heading.today .tg-date {
  color: var(--on-accent);
  background: var(--grad);
  box-shadow: 0 3px 12px -3px var(--glow);
}

.tg-allday-grid {
  position: relative;
  display: grid;
  flex: 1;
  grid-template-rows: repeat(var(--lanes), 22px);
  grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
  gap: 2px 0;
  max-height: 96px;
  padding: 4px 0;
  overflow-y: auto;
}

.tg-allday-cell {
  grid-row: 1 / -1;
  border-left: 1px solid var(--line);
}

.tg-allday-cell.weekend,
.tg-col.weekend {
  background: color-mix(in oklab, var(--subtle) 45%, transparent);
}

.tg-allday-cell.today,
.tg-col.today {
  background: color-mix(in oklab, var(--selected) 55%, transparent);
}

.tg-bar {
  display: flex;
  align-items: center;
  min-width: 0;
  padding: 0 6px 0 8px;
  margin: 0 2px;
  font-size: var(--text-label);
  color: var(--ui-text-highlighted);
  text-align: left;
  cursor: pointer;
  background: oklch(68% 0.15 var(--cal-h) / 20%);
  border-radius: 5px;
  box-shadow: inset 3px 0 0 oklch(68% 0.15 var(--cal-h));
}

.tg-bar:hover {
  background: oklch(68% 0.15 var(--cal-h) / 28%);
}

.tg-bar.active {
  background: oklch(68% 0.15 var(--cal-h) / 32%);
  box-shadow: inset 0 0 0 1px oklch(70% 0.15 var(--cal-h));
}

.tg-bar.clip-start {
  margin-left: 0;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

.tg-bar.clip-end {
  margin-right: 0;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.tg-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.tg-canvas {
  position: relative;
  display: flex;
}

.tg-hours {
  position: relative;
}

.tg-hour {
  position: absolute;
  right: 6px;
  font-size: var(--text-tiny);
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  transform: translateY(-50%);
}

.tg-columns {
  display: grid;
  flex: 1;
  grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
  min-width: 0;
}

.tg-col {
  position: relative;
  background-image:
    linear-gradient(var(--line) 1px, transparent 1px),
    linear-gradient(color-mix(in oklab, var(--line) 40%, transparent) 1px, transparent 1px);
  background-size:
    100% 48px,
    100% 24px;
  border-left: 1px solid var(--line);
}

.tg-event {
  position: absolute;
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 2px 6px 2px 8px;
  overflow: hidden;
  font-size: var(--text-label);
  line-height: 1.35;
  color: var(--ui-text-highlighted);
  text-align: left;
  cursor: pointer;
  background: oklch(68% 0.15 var(--cal-h) / 18%);
  border-radius: var(--radius-row);
  box-shadow: inset 3px 0 0 oklch(68% 0.15 var(--cal-h));
  transition: background var(--duration-fast);
}

.tg-event:hover {
  background: oklch(68% 0.15 var(--cal-h) / 28%);
}

.tg-event.active {
  z-index: 1;
  background: oklch(68% 0.15 var(--cal-h) / 34%);
  box-shadow:
    inset 3px 0 0 oklch(68% 0.15 var(--cal-h)),
    0 0 0 1px oklch(70% 0.15 var(--cal-h));
}

.tg-title,
.tg-time,
.tg-loc {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tg-title {
  font-weight: 600;
}

.tg-time,
.tg-loc {
  font-size: var(--text-tiny);
  color: var(--muted);
}

.tg-now {
  position: absolute;
  right: 0;
  left: 0;
  z-index: 2;
  height: 2px;
  margin-top: -1px;
  pointer-events: none;
  background: var(--accent);
}

.tg-now::before {
  position: absolute;
  top: -3px;
  left: -4px;
  width: 8px;
  height: 8px;
  content: '';
  background: var(--accent);
  border-radius: 50%;
}

@media (width <= 640px) {
  .tg {
    --gutter: 36px;
  }

  .tg-weekday {
    display: none;
  }
}
</style>
