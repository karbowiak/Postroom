<script setup lang="ts">
import { useAccountQuery } from '~/composables/useAccountQuery'
import type { GroupwarePreferences } from '../../shared/groupware'
import {
  classifyLocation,
  locationMapLinks,
  placeQuery,
  osmEmbedUrl,
  type EventPlaceResult,
} from '../../shared/event-location'

/** A small OpenStreetMap view of an event location, with links to three map services. */
const props = defineProps<{ location: string }>()
const kind = computed(() => classifyLocation(props.location))
const links = computed(() => (kind.value === 'place' ? locationMapLinks(props.location) : []))
const preferences = useAccountQuery<{ preferences: GroupwarePreferences }>(
  'groupware-preferences',
  request => request('/api/settings/groupware/preferences'),
  { staleTime: 30_000 },
)
const mapsOn = computed(() => preferences.data.value?.preferences.showEventMaps)
// The map is extra detail in a card the reader opened: it loads in the browser, never during render.
const mounted = ref(false)
onMounted(() => (mounted.value = true))
const place = useAccountQuery<EventPlaceResult>(
  () => ['event-place', placeQuery(props.location)],
  request => request('/api/calendar/place', { query: { location: props.location } }),
  { enabled: () => mounted.value && kind.value === 'place' && mapsOn.value === true, staleTime: Infinity },
)
/** The map space is kept until the setting is known, so the links never jump. */
const reserved = computed(() => kind.value === 'place' && mapsOn.value !== false)
const found = computed(() => (place.data.value?.status === 'found' ? place.data.value.place : null))
/** Once the lookup has settled without a place, the frame shrinks to its one-line note. */
const settledEmpty = computed(() => !found.value && (!!place.error.value || !!place.data.value))
const note = computed(() => {
  const status = place.error.value ? 'unavailable' : place.data.value?.status
  if (status === 'missing') return 'OpenStreetMap has no match for this place.'
  if (status === 'unavailable') return 'The map is not available right now.'
  if (status === 'disabled' || status === 'unsupported') return 'No map for this location.'
  return 'Loading map…'
})
</script>

<template>
  <div v-if="links.length" class="event-map">
    <div v-if="reserved" :class="['event-map-frame', { 'is-empty': settledEmpty }]">
      <iframe
        v-if="found"
        :src="osmEmbedUrl(found)"
        :title="`Map of ${location}`"
        loading="lazy"
        referrerpolicy="no-referrer"
        sandbox="allow-scripts allow-same-origin allow-popups"
      />
      <p v-else class="event-map-note" role="status">
        <UIcon name="i-lucide-map" />
        {{ note }}
      </p>
    </div>
    <ul class="event-map-links">
      <li v-for="link in links" :key="link.href">
        <a
          :href="link.href"
          target="_blank"
          rel="noopener noreferrer"
          :aria-label="link.label"
          :title="link.label"
          ><UIcon :name="link.icon" /><span>{{ link.name }}</span></a
        >
      </li>
    </ul>
  </div>
</template>

<style>
.event-map {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.event-map-frame {
  position: relative;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  background: var(--subtle);
  border: 1px solid var(--line);
  border-radius: 8px;
}

.event-map-frame.is-empty {
  aspect-ratio: auto;
  background: transparent;
  border: 0;
}

.event-map-frame.is-empty .event-map-note {
  position: static;
  justify-content: flex-start;
  padding: 0;
}

.event-map-frame iframe {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
}

/* Dark mode turns the OpenStreetMap tiles dark; light mode shows them as they are. */
.dark .event-map-frame iframe {
  filter: invert(0.9) hue-rotate(180deg) saturate(0.7);
}

.event-map-note {
  position: absolute;
  inset: 0;
  display: flex;
  gap: 6px;
  align-items: center;
  justify-content: center;
  padding: 12px;
  font-size: var(--text-meta);
  color: var(--muted);
  text-align: center;
}

/* Each map service is a small button with its logo: a comfortable touch target. */
.event-map-links {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.event-map-links a {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  min-height: 36px;
  padding: 0 12px;
  font-size: var(--text-meta);
  font-weight: 550;
  color: var(--ui-text);
  background: var(--ui-bg-elevated);
  border: 1px solid var(--line);
  border-radius: 999px;
  transition: background-color var(--duration-fast);
}

.event-map-links a:hover {
  background: var(--ui-bg-accented, var(--ui-bg-elevated));
}

.event-map-links a > span:first-child {
  width: 15px;
  height: 15px;
}

@media (pointer: coarse) {
  .event-map-links a {
    min-height: 40px;
  }
}
</style>
