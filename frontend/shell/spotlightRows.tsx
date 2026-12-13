// The spotlight's rows: a result with its query words marked, a section and a heading, and the date
// tile of an event.
import { View } from 'nsh'
import { Text } from '../ui/text'
import type { ViewRef } from 'nsh/types'
import arrowRight from '../assets/icons/arrow-right.svg'
import enterIcon from '../assets/icons/corner-down-left.svg'
import { shortDay } from '../data/calendar'
import { formatCount, shortMonths } from '../data/format'
import { zonedParts } from '../data/time'
import { highlightRuns } from '../state/spotlight'
import { Icon, Spacer } from '../ui/primitives'
import { focusRing, tokenColor } from '../ui/theme'
import { lookClass } from '../ui/look'

/** Marks every query word in `text`, as the reference marks search hits. */
export function Highlight(props: { text: string; terms: string[]; class?: string }) {
  return <Text class={'truncate ' + (props.class ?? '')}>
    {highlightRuns(props.text, props.terms).map(part => part.hit ? <Text class="bg-primary/20 text-foreground-strong">{part.text}</Text> : part.text)}
  </Text>
}

export function Row(props: { selected: boolean; press: () => void; lead: any; title: string; terms: string[]; caption: string; meta?: string; testID?: string; ref?: (ref: ViewRef) => void }) {
  return <View ref={r => props.ref?.(r)} role="button" focusable testID={props.testID} accessibilityLabel={props.title} accessibilityState={{ selected: props.selected }} onPress={props.press}
    class={lookClass(focusRing + ' ' + ('flex-row items-center gap-3 mx-2 px-2.5 py-2 rounded-row border ' + (props.selected ? 'bg-selected border-selected-ring' : 'border-transparent hover:bg-hover')))}>
    {props.lead}
    <View class="flex-1 min-w-0 gap-0.5">
      <Highlight text={props.title} terms={props.terms} class={lookClass("text-body font-medium text-foreground-strong")} />
      <Highlight text={props.caption} terms={props.terms} class={lookClass("text-small text-muted-foreground")} />
    </View>
    {props.meta ? <Text class="text-meta text-muted-foreground tabular-nums">{props.meta}</Text> : null}
    {props.selected ? <View class="w-6 h-6 rounded-[6px] border border-border items-center justify-center"><Icon src={enterIcon} size={12} /></View> : null}
  </View>
}

export function Section(props: { label: string; icon: any; count: number; viewAll?: () => void; testID?: string; children?: any }) {
  return <View class="gap-1 pb-2">
    <View class="flex-row items-center gap-2 px-5 pt-3 pb-1">
      <Icon src={props.icon} size={13} />
      <Text class="text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">{props.label}</Text>
      <View class="px-1.5 rounded-[5px] bg-muted"><Text class="text-tiny text-muted-foreground">{formatCount(props.count)}</Text></View>
      <Spacer />
      {props.viewAll ? <View role="button" focusable testID={props.testID} accessibilityLabel={'View all ' + props.label.toLowerCase()} onPress={props.viewAll} class={focusRing + ' flex-row items-center gap-1'}>
        <Text class="text-meta font-medium text-primary">View all</Text><Icon src={arrowRight} size={12} color={tokenColor('primary')} />
      </View> : null}
    </View>
    {props.children}
  </View>
}

export function Heading(props: { label: string; action?: { label: string; press: () => void; testID?: string } }) {
  return <View class="flex-row items-center h-7 px-1">
    <Text class="flex-1 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">{props.label}</Text>
    {props.action ? <View class={focusRing} role="button" focusable testID={props.action.testID} accessibilityLabel={props.action.label} onPress={props.action.press}>
      <Text class="text-meta font-medium text-primary">{props.action.label}</Text>
    </View> : null}
  </View>
}

export function DateTile(props: { day?: string; date?: string }) {
  let dayLabel = ''
  let monthLabel = ''
  if (props.day) {
    const [d = '', m = ''] = shortDay(props.day).split(' ')
    dayLabel = d
    monthLabel = m.toUpperCase()
  } else if (props.date) {
    const p = zonedParts(props.date)
    if (!p) return null
    dayLabel = String(p.day)
    monthLabel = shortMonths[p.month - 1]!.toUpperCase()
  } else {
    return null
  }
  return <View class={lookClass("w-9 h-9 rounded-control bg-c-green/15 items-center justify-center")}>
    <Text class="text-small font-bold text-c-green leading-none">{dayLabel}</Text>
    <Text class="text-tiny font-semibold text-c-green leading-none">{monthLabel}</Text>
  </View>
}
