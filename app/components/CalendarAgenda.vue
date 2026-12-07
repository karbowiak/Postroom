<script setup lang="ts">
import {
  dayLabel,
  eventDuration,
  eventMoment,
  shortDay,
  weekdayOf,
  type CalendarEvent,
  type PlacedCalendarEvent,
} from '~/utils/calendar'

const props = withDefaults(
  defineProps<{
    day: string
    today: string
    events: PlacedCalendarEvent[]
    comingUp: [string, PlacedCalendarEvent[]][]
    pending: boolean
    upcomingPending: boolean
    hue: (event: CalendarEvent) => { '--cal-h': number }
    /** False until a writable calendar exists. */
    canCreate?: boolean
  }>(),
  { canCreate: true },
)
const emit = defineEmits<{
  peek: [event: CalendarEvent, origin: MouseEvent]
  create: [day: string]
}>()

/** "Tomorrow" or "in 9 days", counted in whole calendar days from today. */
function daysUntil(day: string) {
  const days = Math.round(
    (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${props.today}T00:00:00Z`)) / 86_400_000,
  )
  if (days === 1) return 'Tomorrow'
  return days > 1 ? `In ${days} days` : ''
}
/** The end time under a timed event's start: the clock on the same day, else how long it lasts. */
function endsAt(event: CalendarEvent) {
  if (event.allDay) return ''
  const start = eventMoment(event.start)
  const end = eventMoment(event.end)
  if (end.clock === start.clock && end.day === start.day) return ''
  return end.day === start.day ? end.clock : eventDuration(event)
}
</script>

<template>
  <div class="cal-side-stack">
    <section class="pane cal-detail" aria-label="Day agenda">
      <header class="pane-header cal-agenda-head">
        <span class="cal-agenda-date">{{ Number(day.slice(8, 10)) }}</span>
        <div>
          <h2>{{ day === today ? 'Today' : weekdayOf(day) }}</h2>
          <span>{{ dayLabel(day) }}</span>
        </div>
        <UButton
          v-if="canCreate"
          icon="i-lucide-plus"
          variant="ghost"
          color="neutral"
          size="sm"
          class="cal-agenda-add"
          :aria-label="`New event on ${dayLabel(day)}`"
          @click="emit('create', day)"
        />
      </header>
      <ol v-if="events.length" class="pane-scroll cal-agenda">
        <li v-for="item in events" :key="item.event.id">
          <button
            class="list-row cal-agenda-item"
            :style="hue(item.event)"
            :data-event-id="item.event.id"
            @click="emit('peek', item.event, $event)"
          >
            <span class="cal-agenda-time"
              >{{ item.clock || (item.continues ? 'Cont.' : 'All day')
              }}<small v-if="item.clock && endsAt(item.event)">{{ endsAt(item.event) }}</small></span
            >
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
        <UIcon mode="svg" name="i-lucide-coffee" />
        <h2>{{ pending ? 'Loading…' : 'Nothing scheduled' }}</h2>
      </div>
    </section>

    <section class="pane cal-detail" aria-label="Coming up">
      <header class="pane-header cal-upcoming-head">
        <h2><UIcon name="i-lucide-calendar-clock" />Coming up</h2>
        <span class="muted">Next 14 days</span>
      </header>
      <div v-if="comingUp.length" class="pane-scroll cal-upcoming-list">
        <section v-for="[upcomingDay, items] in comingUp" :key="upcomingDay" class="cal-upcoming-day">
          <h3>
            <span>{{ weekdayOf(upcomingDay).slice(0, 3) }}</span>{{ shortDay(upcomingDay)
            }}<em class="cal-upcoming-relative">{{ daysUntil(upcomingDay) }}</em>
          </h3>
          <button
            v-for="item in items"
            :key="item.event.id"
            class="list-row cal-agenda-item"
            :style="hue(item.event)"
            :data-event-id="item.event.id"
            @click="emit('peek', item.event, $event)"
          >
            <span class="cal-agenda-time"
              >{{ item.clock || 'All day'
              }}<small v-if="item.clock && endsAt(item.event)">{{ endsAt(item.event) }}</small></span
            >
            <span class="cal-agenda-copy">
              <strong>{{ item.event.summary || 'Untitled event' }}</strong>
              <span>{{ item.event.location || item.event.calendar }}</span>
            </span>
          </button>
        </section>
      </div>
      <div v-else class="pane-empty cal-agenda-empty">
        <UIcon mode="svg" name="i-lucide-sun" />
        <h2>{{ upcomingPending ? 'Loading…' : 'A quiet two weeks' }}</h2>
      </div>
    </section>
  </div>
</template>

<style>
/* Day agenda */
.cal-agenda-head {
  display: flex;
  gap: 14px;
  align-items: center;
}

.cal-agenda-head h2 {
  font-size: var(--text-heading);
  font-weight: 650;
  color: var(--ui-text-highlighted);
}

.cal-agenda-head span:not(.cal-agenda-date) {
  font-size: var(--text-meta);
  color: var(--muted);
}

.cal-agenda-date {
  display: grid;
  place-items: center;
  width: 48px;
  height: 48px;
  font-size: var(--text-page);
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
  font-size: var(--text-meta);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.cal-agenda-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding-left: 12px;
  border-left: 3px solid oklch(68% 0.15 var(--cal-h));
}

.cal-agenda-copy strong {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--text-small);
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
  font-size: var(--text-label);
  color: var(--muted);
  white-space: nowrap;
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

.cal-upcoming-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.cal-upcoming-head h2 {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: var(--text-body);
  font-weight: 650;
  color: var(--ui-text-highlighted);
}

.cal-upcoming-head .iconify {
  color: var(--accent);
}

.cal-upcoming-head .muted {
  font-size: var(--text-meta);
}

.cal-upcoming-list {
  padding: 2px 6px 10px;
}

.cal-upcoming-day h3 {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 10px 10px 4px;
  font-size: var(--text-label);
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  background: var(--card-solid);
}

.cal-agenda-time small {
  display: block;
  font-size: var(--text-label);
  font-weight: 400;
  color: var(--muted);
}

.cal-upcoming-relative {
  margin-left: 6px;
  font-style: normal;
  font-weight: 500;
  text-transform: none;
  letter-spacing: 0;
}

.cal-upcoming-relative::before {
  content: '· ';
}

.cal-upcoming-day h3 span {
  margin-right: 6px;
  color: var(--accent);
}

@media (width <= 900px) {
  .cal-detail {
    min-height: 280px;
  }

  .cal-side-stack {
    grid-template-rows: auto auto;
  }
}

/* The day and the next two weeks read as one agenda under quiet sticky day headers. */
.adaptive-shell .cal-side-stack {
  display: flex;
  flex-direction: column;
  gap: 0;
}

.adaptive-shell .cal-side-stack > .cal-detail {
  min-height: 0;
}

/* The day headings line up with the agenda heading above them. */
.adaptive-shell .cal-side-stack .cal-upcoming-day > h3 {
  margin-inline: -8px;
}

.adaptive-shell .cal-upcoming-day h3 span {
  margin-right: 0;
  color: inherit;
}

.adaptive-shell .cal-side-stack .pane-scroll {
  flex: none;
  height: auto;
  min-height: 0;
  max-height: none;
  padding: 0 8px;
}

/* Each event is its own card on the agenda background (docs/design.md: one item is one region). */
.cal-side-stack :is(.cal-agenda, .cal-upcoming-day) {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
}

.adaptive-shell .cal-side-stack .cal-agenda-item {
  padding: 12px;
  border-radius: var(--radius-card);
  box-shadow: var(--row-card-shadow);
}

.cal-side-stack .cal-agenda-item:not(:hover, .active) {
  background: var(--row-card);
}

.cal-side-stack > .cal-detail {
  overflow: visible;
  background: transparent;
  border: 0;
  border-radius: 0;
  box-shadow: none;
}

.cal-side-stack .pane-scroll {
  overflow: visible;
}

.cal-agenda-head,
.cal-upcoming-day > h3 {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  gap: 6px;
  align-items: baseline;
  min-height: 0;
  padding: 12px 16px 4px;
  margin: 0;
  font-size: var(--text-meta);
  font-weight: 650;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  background: var(--ui-bg);
  border: 0;
}

.cal-agenda-head .cal-agenda-date,
.cal-agenda-head .cal-agenda-add,
.cal-upcoming-head {
  display: none;
}

.cal-agenda-head > div {
  display: flex;
  gap: 6px;
  align-items: baseline;
}

.cal-agenda-head h2,
.cal-agenda-head span {
  font-size: var(--text-meta);
  font-weight: 650;
  color: var(--muted);
}

.cal-agenda-head h2::after {
  margin-left: 6px;
  content: '·';
}

.cal-agenda-empty {
  flex-direction: row;
  gap: 8px;
  justify-content: flex-start;
  min-height: 0;
  padding: 6px 16px 12px;
}

.cal-agenda-empty svg {
  width: 16px;
  height: 16px;
}

.cal-agenda-empty h2 {
  font-size: var(--text-small);
  font-weight: 500;
  color: var(--muted);
}

.cal-side-stack .cal-agenda-copy {
  min-width: 0;
}

.cal-side-stack .cal-agenda-copy > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Wider screens: the agenda is one card on the right with one scroll. */
@media (width >= 700px) {
  .adaptive-shell .cal-side-stack {
    overflow: hidden auto;
    background: var(--ui-bg);
    border: 1px solid var(--line);
    border-radius: var(--radius-card);
  }

  .cal-agenda-head,
  .cal-upcoming-day > h3 {
    padding-top: 12px;
  }

  .cal-upcoming-list {
    padding-bottom: 16px;
  }
}
</style>
