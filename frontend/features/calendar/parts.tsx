// Small pieces the calendar views share: icons, calendar colors and the agenda row.
import { View } from 'nsh'
import { Text } from '../../ui/text'
import type { ViewRef } from 'nsh/types'
import alignLeft from '../../assets/icons/align-left.svg'
import bell from '../../assets/icons/bell.svg'
import calendarCheck from '../../assets/icons/calendar-check.svg'
import coffee from '../../assets/icons/coffee.svg'
import maximize from '../../assets/icons/maximize-2.svg'
import repeat from '../../assets/icons/repeat.svg'
import { endsAt, hueColor } from '../../data/calendar'
import type { CalendarEvent, PlacedCalendarEvent } from '../../data/calendar'
import { useWorkspace } from '../../state/workspace'
import { icon } from '../../ui/icons'
import { Icon } from '../../ui/primitives'
import { isPhone, elevation, focusRing } from '../../ui/theme'
import { useEventActions } from './eventActions'
import { lookClass } from '../../ui/look'

export const calendarIcon = {
  alignLeft, bell, calendarCheck, calendar: icon.calendar, check: icon.check,
  chevronDown: icon.down, chevronLeft: icon.chevronLeft, chevronRight: icon.chevronRight,
  clock: icon.clock, coffee, lock: icon.lock, mapPin: icon.mapPin,
  maximize, pencil: icon.pencil, plus: icon.plus, repeat, sun: icon.sun, trash: icon.trash, close: icon.close,
}

/** The reference's `oklch(68% 0.15 var(--cal-h))`, with an alpha for fills. */
export const calColor = (hue: number, alpha = 1) => hueColor(hue, alpha)
/** The reference's facts and dialog icons: `oklch(70% 0.14 var(--cal-h))`. */
export const calInk = (hue: number) => hueColor(hue, 1, 0.7, 0.14)

/** A calendar's color dot. */
export function CalDot(props: { hue: number; size?: number }) {
  return <View class="rounded-full" style={{ width: props.size ?? 8, height: props.size ?? 8, backgroundColor: calColor(props.hue) }} />
}

/**
 * One agenda entry: start and end on the left, title and place on the right of a calendar-colored
 * rule. `card` draws it as its own card, as the phone's agenda does.
 */
export function AgendaRow(props: { item: PlacedCalendarEvent; anchor: string; upcoming?: boolean; card?: boolean }) {
  const { calendar } = useWorkspace()
  let ref: ViewRef | undefined
  const event = (): CalendarEvent => props.item.event
  const hue = () => calendar.hueOf(event())
  const active = () => calendar.peek()?.anchor === props.anchor
  const time = () => props.item.clock || (props.item.continues && !props.upcoming ? 'Cont.' : 'All day')
  const end = () => props.item.clock ? endsAt(event()) : ''
  const { Wrap, openSheet } = useEventActions(event, () => props.anchor, () => ref)
  return <Wrap><View ref={r => ref = r} role="button" focusable testID={props.anchor} accessibilityLabel={event().summary || 'Untitled event'}
    accessibilityState={{ selected: active() }} onLongPress={isPhone() ? openSheet : undefined}
    onPress={e => e.clickCount === 2 ? calendar.expand(event()) : calendar.peekAt(event(), props.anchor, ref)}
    class={lookClass(focusRing + ' ' + ('flex-row gap-3 p-2.5 rounded-row border '
      + (active() ? 'bg-selected border-selected-ring ' : 'border-transparent hover:bg-hover ')
      + (props.card && !active() ? 'bg-card p-3 rounded-card ' + elevation.raised() + ' ' : '')))}>
    <View style={{ width: 48 }} class="pt-px">
      <Text class="text-meta font-semibold text-muted-foreground tabular-nums">{time()}</Text>
      {end() ? <Text class="text-label text-muted-foreground tabular-nums">{end()}</Text> : null}
    </View>
    <View class="flex-1 min-w-0 gap-1 pl-3" style={{ borderLeftWidth: 3, borderLeftColor: calColor(hue()) }}>
      <Text class="text-small font-semibold text-foreground-strong truncate">{event().summary || 'Untitled event'}</Text>
      {event().location && !props.upcoming
        ? <View class="flex-row items-center gap-1 min-w-0"><Icon src={icon.mapPin} size={11} /><Text class="flex-1 text-label text-muted-foreground truncate">{event().location}</Text></View>
        : <Text class="text-label text-muted-foreground truncate">{(props.upcoming && event().location) || event().calendar}</Text>}
    </View>
  </View></Wrap>
}
