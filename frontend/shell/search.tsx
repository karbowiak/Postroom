import { context, View } from 'nsh'
import { Text } from '../ui/text'
import type { ViewRef } from 'nsh/types'
import { noteTrigger } from '../ui/controls'
import { shortcutLabel } from '../state/shortcuts'
import { icon } from '../ui/icons'
import { Icon, Kbd } from '../ui/primitives'
import { focusRing } from '../ui/theme'
import type { Spotlight } from '../state/spotlight'
import { lookClass } from '../ui/look'

export const SpotlightContext = context<Spotlight | null>(null)

export function useSpotlight() {
  const spotlight = SpotlightContext()
  if (!spotlight) throw new Error('useSpotlight() needs a SpotlightContext.Provider')
  return spotlight
}

/** The top bar's search field, the reference's ArchiveSearch trigger: it opens the spotlight. */
export function SearchField(props: { class?: string }) {
  const spotlight = useSpotlight()
  let ref: ViewRef | undefined
  return <View ref={r => ref = r} role="button" focusable testID="search-trigger" accessibilityLabel="Search your archive"
    accessibilityState={{ hasPopup: true }} onPress={() => { noteTrigger(ref); spotlight.open.set(true) }}
    class={lookClass(focusRing + ' ' + ('flex-row items-center gap-2 min-h-9 rounded-control border border-input bg-background-muted px-2.5 hover:bg-hover ' + (props.class ?? '')))}>
    <Icon src={icon.search} size={15} />
    <Text class="flex-1 text-body text-muted-foreground truncate">Search your archive</Text>
    <Kbd keys={shortcutLabel('mod+k')} />
  </View>
}
