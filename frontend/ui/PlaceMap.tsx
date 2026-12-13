// A place's map, shared by Calendar's events and Contacts' addresses.
import { colorScheme, computed, openUrl, signal, View, WebView } from 'nsh'
import { Text } from './text'
import { classifyLocation, locationMapLinks, osmEmbedUrl, placeQuery } from '../data/places'
import { useWorkspace } from '../state/workspace'
import externalLink from '../assets/icons/external-link.svg'
import mapIcon from '../assets/icons/map.svg'
import { Icon } from './primitives'
import { focusRing } from './theme'
import { lookClass } from './look'
import { tip } from './tooltip'

/**
 * A place's map, the reference's CalendarEventMap: OpenStreetMap's embedded map of the found place
 * in a web view (darkened in the dark theme), then links to three map services. Until the lookup
 * settles the frame keeps its space; without a place it shrinks to a one-line note.
 */
export function PlaceMap(props: { location: string; square?: boolean }) {
  const { calendar, api, queries } = useWorkspace()
  const place = computed(() => classifyLocation(props.location) === 'place')
  const mapsEnabled = computed(() => calendar.preferences.data()?.eventMaps)
  const mapsShown = computed(() => mapsEnabled() !== false)
  const lookup = queries.query(() => place() && mapsEnabled() ? ['calendar', 'place', placeQuery(props.location)] : false,
    () => api.get('/api/places', { query: { location: props.location } }), { staleTime: Infinity })
  const failed = signal(false)
  const embedUrl = computed(() => {
    const result = lookup.data()
    return result?.status === 'found' && !failed() ? osmEmbedUrl(result.place) : null
  })
  const note = () => {
    const result = lookup.data()
    if (lookup.error() || failed()) return 'The map is not available right now.'
    if (!result) return 'Loading map…'
    if (result.status === 'missing') return 'OpenStreetMap has no match for this place.'
    if (result.status === 'unavailable') return 'The map is not available right now.'
    return 'No map for this location.'
  }
  // The tiles have no dark style: the reference inverts them, keeping the hues.
  const darken = () => colorScheme() === 'dark'
    ? "document.documentElement.style.filter='invert(0.9) hue-rotate(180deg) saturate(0.7)';true;" : undefined
  return <>{place() ? <View class="gap-2 min-w-0">
    {mapsShown() ? embedUrl()
      ? <View testID="event-map" class="w-full rounded-[8px] border border-border overflow-hidden bg-muted" style={{ aspectRatio: props.square ? 1 : 16 / 9 }}>
        <WebView src={embedUrl()!} accessibilityLabel={`Map of ${props.location}`} class="flex-1"
          allowNavigation={['www.openstreetmap.org', '*.openstreetmap.org']} incognito scrollable={false}
          injectedJavaScript={darken()} onError={() => failed.set(true)} />
      </View>
      : <View class="flex-row items-center gap-1.5">
        <Icon src={mapIcon} size={13} />
        <Text class="flex-1 text-meta text-muted-foreground">{note()}</Text>
      </View> : null}
    <View class="flex-row flex-wrap gap-1.5">
      {locationMapLinks(props.location).map(link => <View role="link" focusable accessibilityLabel={link.label} tooltip={tip(link.label)} onPress={() => void openUrl(link.href)}
        class={lookClass(focusRing + ' flex-row items-center gap-1 min-h-6 px-2 rounded-control border border-border bg-card hover:bg-hover')}>
        <Icon src={externalLink} size={11} />
        <Text class="text-meta font-medium text-foreground">{link.name}</Text>
      </View>)}
    </View>
  </View> : null}</>
}
