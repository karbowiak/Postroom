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
    <div v-if="reserved" class="event-map-frame">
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
        <a :href="link.href" target="_blank" rel="noopener noreferrer"
          ><UIcon name="i-lucide-arrow-up-right" />{{ link.label }}</a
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

.event-map-frame iframe {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
}

/* OpenStreetMap only draws light tiles. Inverting them keeps the map from glaring in dark mode. */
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
  font-size: 12px;
  color: var(--muted);
  text-align: center;
}

.event-map-links {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  font-size: 12px;
}

.event-map-links a {
  display: inline-flex;
  gap: 3px;
  align-items: center;
  color: var(--accent);
}
</style>
