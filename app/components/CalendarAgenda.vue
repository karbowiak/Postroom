<script setup lang="ts">
import { dayLabel, shortDay, weekdayOf, type CalendarEvent, type PlacedCalendarEvent } from '~/utils/calendar'

withDefaults(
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
            <span>{{ weekdayOf(upcomingDay).slice(0, 3) }}</span>{{ shortDay(upcomingDay) }}
          </h3>
          <button
            v-for="item in items"
            :key="item.event.id"
            class="list-row cal-agenda-item"
            :style="hue(item.event)"
            :data-event-id="item.event.id"
            @click="emit('peek', item.event, $event)"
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

@media (width <= 900px) {
  .cal-detail {
    min-height: 280px;
  }

  .cal-side-stack {
    grid-template-rows: auto auto;
  }
}
</style>
