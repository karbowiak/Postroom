<script setup lang="ts">
import { type CalendarEvent, calendarHue, dayLabel, eventDuration, eventMoment } from '~/utils/calendar'

const props = defineProps<{
  event: CalendarEvent
  range: string
  editable: boolean
  /** Each event's calendar colour; without it, a hue derived from the calendar name. */
  hueOf?: (event: CalendarEvent) => number
}>()
const emit = defineEmits<{ expand: []; close: []; delete: [occurrence: boolean] }>()
const hue = computed(() => props.hueOf?.(props.event) ?? calendarHue(props.event.calendar))
const confirming = ref(false)
watch(
  () => props.event.id,
  () => {
    confirming.value = false
  },
)
const mapLink = computed(
  () => `https://www.openstreetmap.org/search?query=${encodeURIComponent(props.event.location)}`,
)
</script>

<template>
  <article class="cal-card" :style="{ '--cal-h': hue }" aria-label="Event">
    <header class="cal-card-head">
      <h2>{{ event.summary || 'Untitled event' }}</h2>
      <UButton
        icon="i-lucide-maximize-2"
        variant="ghost"
        color="neutral"
        size="xs"
        aria-label="Open event"
        title="Open event"
        @click="emit('expand')"
      />
      <UButton
        icon="i-lucide-x"
        variant="ghost"
        color="neutral"
        size="xs"
        aria-label="Close"
        @click="emit('close')"
      />
    </header>
    <dl class="cal-card-facts">
      <dt><UIcon name="i-lucide-clock" /></dt>
      <dd>
        {{ dayLabel(eventMoment(event.start).day) }} · {{ range }}
        <span v-if="!event.allDay && eventDuration(event)" class="muted"> · {{ eventDuration(event) }}</span>
      </dd>
      <template v-if="event.location">
        <dt><UIcon name="i-lucide-map-pin" /></dt>
        <dd>
          {{ event.location }}
          <a :href="mapLink" target="_blank" rel="noopener noreferrer" aria-label="Open in map"
            ><UIcon name="i-lucide-arrow-up-right"
          /></a>
        </dd>
      </template>
      <dt><span class="cal-dot" /></dt>
      <dd>
        {{ event.calendar }}
        <span v-if="event.recurring" class="cal-card-badge"><UIcon name="i-lucide-repeat" />Repeats</span>
      </dd>
    </dl>
    <p v-if="event.description" class="cal-card-description">{{ event.description }}</p>
    <footer v-if="editable" class="cal-card-actions">
      <template v-if="!confirming">
        <UButton icon="i-lucide-pencil" size="sm" variant="soft" @click="emit('expand')">Edit</UButton>
        <UButton icon="i-lucide-trash-2" size="sm" variant="ghost" color="error" @click="confirming = true"
          >Delete</UButton
        >
      </template>
      <template v-else>
        <span class="cal-card-confirm">{{ event.recurring ? 'Delete which?' : 'Delete this event?' }}</span>
        <UButton v-if="event.recurring" size="sm" color="error" variant="soft" @click="emit('delete', true)"
          >This occurrence</UButton
        >
        <UButton size="sm" color="error" @click="emit('delete', false)">{{
          event.recurring ? 'Whole series' : 'Delete'
        }}</UButton>
        <UButton size="sm" variant="ghost" color="neutral" @click="confirming = false">Cancel</UButton>
      </template>
    </footer>
  </article>
</template>

<style>
.cal-card {
  width: min(360px, calc(100vw - 32px));
  overflow: hidden;
  border-top: 4px solid oklch(68% 0.15 var(--cal-h));
}

.cal-card-head {
  display: flex;
  gap: 4px;
  align-items: flex-start;
  padding: 14px 12px 8px 16px;
}

.cal-card-head h2 {
  flex: 1;
  min-width: 0;
  font-size: 16px;
  font-weight: 650;
  line-height: 1.35;
  color: var(--ui-text-highlighted);
  overflow-wrap: anywhere;
}

.cal-card-facts {
  display: grid;
  grid-template-columns: 18px 1fr;
  gap: 8px 10px;
  align-items: start;
  padding: 0 16px 12px;
  font-size: 13px;
}

.cal-card-facts dt {
  display: grid;
  place-items: center;
  height: 20px;
  color: oklch(70% 0.14 var(--cal-h));
}

.cal-card-facts dd {
  min-width: 0;
  line-height: 20px;
  color: var(--ui-text-highlighted);
  overflow-wrap: anywhere;
}

.cal-card-facts a {
  color: var(--accent);
}

.cal-card-badge {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  padding: 0 7px;
  margin-left: 6px;
  font-size: 11px;
  color: var(--muted);
  background: var(--subtle);
  border-radius: 999px;
}

.cal-card-description {
  display: -webkit-box;
  padding-top: 10px;
  margin: 0 16px 12px;
  overflow: hidden;
  -webkit-line-clamp: 4;
  font-family: var(--reading-font);
  font-size: 13px;
  line-height: 1.55;
  color: var(--muted);
  white-space: pre-wrap;
  border-top: 1px solid var(--line);
  -webkit-box-orient: vertical;
}

.cal-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  padding: 10px 12px 12px 16px;
  background: color-mix(in oklab, var(--subtle) 50%, transparent);
  border-top: 1px solid var(--line);
}

.cal-card-confirm {
  margin-right: auto;
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
}
</style>
