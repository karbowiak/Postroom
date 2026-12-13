import { View } from 'nsh'
import type { ViewRef } from 'nsh/types'
import { noteTrigger } from '../../ui/controls'
import { elevation, focusRing, tokenColor } from '../../ui/theme'
import { tip } from '../../ui/tooltip'
import compose from '../../assets/icons/square-pen.svg'
import { Icon } from '../../ui/primitives'
import { useComposer } from '../../state/composer'

/**
 * Compose on a phone, the reference's floating `MailComposeButton`: a round accent button at the
 * bottom right of the list. Wider screens have New mail in the top bar.
 */
export function ComposeFab() {
  const { open } = useComposer()
  let ref: ViewRef | undefined
  return <View class="absolute right-4 bottom-4">
    <View ref={r => { ref = r }} role="button" focusable testID="compose" accessibilityLabel="Compose message" tooltip={tip('Compose message')} onPress={() => { noteTrigger(ref); open('new') }}
      class={focusRing + ' ' + ('w-14 h-14 rounded-full bg-primary items-center justify-center hover:opacity-90 ' + elevation.floating())}>
      <Icon src={compose} size={22} color={tokenColor('primary-foreground')} />
    </View>
  </View>
}
