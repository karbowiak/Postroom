<script setup lang="ts">
import { computed } from 'vue'
import { addDays, spanDays, swipePage } from '~/utils/calendar'

/**
 * The week around the selected day, above a phone's Day and 3 days grid: tap a day to open it,
 * swipe sideways for the previous or next week. A dot marks days with events.
 */
const props = defineProps<{ selected: string; today: string; busyDays: ReadonlySet<string> }>()
const emit = defineEmits<{ select: [day: string] }>()

const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'narrow', timeZone: 'UTC' })
const label = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
})
const days = computed(() =>
  spanDays('week', props.selected).map(day => {
    const date = new Date(`${day}T00:00:00Z`)
    return { day, initial: weekday.format(date), number: date.getUTCDate(), label: label.format(date) }
  }),
)

let touch: { x: number; y: number } | undefined
function swipeStart(event: TouchEvent) {
  const point = event.touches[0]
  touch = point && event.touches.length === 1 ? { x: point.clientX, y: point.clientY } : undefined
}
function swipeEnd(event: TouchEvent) {
  const point = event.changedTouches[0]
  if (!touch || !point) return
  const page = swipePage(point.clientX - touch.x, point.clientY - touch.y)
  touch = undefined
  if (page) emit('select', addDays(props.selected, page * 7))
}
</script>

<template>
  <div
    class="cal-strip"
    role="group"
    aria-label="Week"
    data-swipe-exempt
    @touchstart.passive="swipeStart"
    @touchend="swipeEnd"
  >
    <button
      v-for="item in days"
      :key="item.day"
      type="button"
      :class="['cal-strip-day', { selected: item.day === selected, today: item.day === today }]"
      :aria-label="item.label"
      :aria-pressed="item.day === selected"
      @click="emit('select', item.day)"
    >
      <span class="cal-strip-initial" aria-hidden="true">{{ item.initial }}</span>
      <span class="cal-strip-number">{{ item.number }}</span>
      <span :class="['cal-strip-dot', { busy: busyDays.has(item.day) }]" aria-hidden="true" />
    </button>
  </div>
</template>

<style>
.cal-strip {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  padding: 6px 8px 8px;
  touch-action: pan-y;
  border-bottom: 1px solid var(--line);
}

.cal-strip-day {
  display: grid;
  gap: 2px;
  justify-items: center;
  min-height: var(--touch-target);
  padding: 4px 0;
  color: var(--ui-text);
  cursor: pointer;
}

.cal-strip-initial {
  font-size: var(--text-label);
  font-weight: 600;
  color: var(--muted);
}

.cal-strip-number {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  font-size: var(--text-body);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  border-radius: 50%;
}

.cal-strip-day.today .cal-strip-number {
  color: var(--accent);
}

.cal-strip-day.selected .cal-strip-number {
  color: var(--on-accent);
  background: var(--accent-fill);
}

.cal-strip-dot {
  width: 4px;
  height: 4px;
  border-radius: 50%;
}

.cal-strip-dot.busy {
  background: var(--muted);
}

/* Below the strip, a single day's grid needs no heading of its own: the strip already shows it. */
.cal-strip + .tg:not(.multi-day) > .tg-head {
  display: none;
}
</style>
