// Selection shared by the classic rows and the cards: the row press and the selection circle.
import { View } from 'nsh'
import type { PressEvent } from 'nsh/types'
import check from '../../assets/icons/check.svg'
import { useWorkspace } from '../../state/workspace'
import { Icon } from '../../ui/primitives'
import { focusRing, isPhone, tokenColor } from '../../ui/theme'
import { tip } from '../../ui/tooltip'
import type { RowTouch } from './swipe'

/** The rows a Shift-click range runs over: the cards in display order, or the classic list. */
function useRangeRows() {
  const { mail, cards } = useWorkspace()
  return () => cards.active() ? cards.messages() : mail.visible()
}

/**
 * The reference's row click (useMailListSelection): ⌘ or Ctrl toggles the row in the selection,
 * Shift selects the range from the last toggled row, a plain click opens it. Once anything is
 * selected, a plain click or tap selects too, so choosing several never opens one by accident.
 */
export function useRowPress(id: () => number, placementId: () => number = id) {
  const { mail } = useWorkspace()
  const rows = useRangeRows()
  return (event?: PressEvent) => {
    const keys = event?.modifiers
    if (!isPhone() && keys && (keys.platform || keys.control)) mail.toggleSelected(placementId())
    else if (!isPhone() && keys?.shift) mail.selectRange(placementId(), rows())
    else if (mail.selected().length) mail.toggleSelected(placementId())
    else mail.open(id(), placementId())
  }
}

/**
 * A row's selection circle, shown while any row is selected and, on the desktops, under the pointer.
 * `size` is the pressable square, `mark` the circle inside it. Shift-click selects the range from the
 * last toggled row, as the reference's checkbox does.
 */
export function SelectCircle(props: { id: number; placementId?: number; label: string; size?: number; mark?: number; class?: string; touch?: RowTouch }) {
  const { mail } = useWorkspace()
  const rows = useRangeRows()
  const pid = () => props.placementId ?? props.id
  const on = () => mail.selected().includes(pid())
  const size = () => props.size ?? 32
  const mark = () => props.mark ?? 18
  const press = (event?: PressEvent) => event?.modifiers?.shift ? mail.selectRange(pid(), rows()) : mail.toggleSelected(pid())
  return <View role="checkbox" focusable accessibilityLabel={props.label} accessibilityState={{ checked: on() }} testID={'select-' + props.id}
    tooltip={tip(on() ? 'Deselect' : 'Select')}
    onPress={props.touch ? props.touch.press(press) : press}
    class={focusRing + ' items-center justify-center rounded-full hover:bg-hover ' + (props.class ?? '')} style={{ width: size(), height: size() }}>
    <View class={'rounded-full border-2 items-center justify-center ' + (on() ? 'border-primary bg-primary' : 'border-muted-foreground/50 bg-card')}
      style={{ width: mark(), height: mark() }}>
      {on() ? <Icon src={check} size={mark() > 16 ? 11 : 10} color={tokenColor('primary-foreground')} /> : null}
    </View>
  </View>
}
