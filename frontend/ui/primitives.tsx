// Reusable pieces, styled with theme-token classes so a port of the reference's Tailwind
// templates maps class for class. Each takes `class` and appends it: later classes win.
import { Image, View } from 'nsh'
import { Text } from './text'
import type { ImageAsset, ViewRef } from 'nsh/types'
import type { MailTag } from '../data/mail'
import { initials } from '../data/people'
import { icon } from './icons'
import { color, isPhone, personHue, tagTone, tokenColor, elevation, focusRing } from './theme'
import { lookClass } from './look'
import { tip } from './tooltip'

export function Icon(props: { src: ImageAsset; color?: string; size?: number }) {
  return <Image src={props.src} style={{ width: props.size ?? 17, height: props.size ?? 17, tintColor: props.color ?? color.muted }} />
}

export function Spacer() {
  return <View class="flex-1" />
}

/** A card on the canvas: the reference's panes, menus and dialogs. */
export function Pane(props: { class?: string; testID?: string; children?: any
  /** A landmark's name: the pane is a region screen readers list and jump to (F6 cycles them). */
  region?: string
  ref?: (ref: ViewRef) => void
  onFocusIn?: () => void
}) {
  // On a phone panes run edge to edge, without the card frame.
  return <View ref={r => props.ref?.(r)} testID={props.testID} onFocusIn={props.onFocusIn} role={props.region ? 'region' : undefined} accessibilityLabel={props.region}
    web={props.region ? { element: 'section' } : undefined} class={lookClass((isPhone() ? 'bg-card overflow-hidden ' : 'bg-card rounded-card border border-border overflow-hidden ' + elevation.surface() + ' ') + (props.class ?? ''))}>
    {props.children}
  </View>
}

/** A navigation button: a top-bar destination or a mailbox. */
export function NavButton(props: {
  label: string; icon: ImageAsset; selected?: boolean; iconOnly?: boolean; count?: number; iconColor?: string; testID?: string; press: () => void
  longPress?: () => void
  /** What a screen reader reads, when the label alone is not enough ("Inbox, Work, 3 unread"). */
  accessibilityLabel?: string
  ref?: (ref: ViewRef) => void
  /** The shortcut that does the same, shown with the label on hover. */
  keys?: string
}) {
  return (
    <View ref={r => props.ref?.(r)} role="button" focusable testID={props.testID} accessibilityLabel={props.accessibilityLabel ?? props.label}
      tooltip={props.iconOnly || props.keys ? tip(props.label, undefined, props.keys) : undefined}
      accessibilityState={{ selected: !!props.selected, current: props.selected ? 'page' : undefined }}
      onPress={props.press} onLongPress={props.longPress}
      class={lookClass(focusRing + ' ' + ('flex-row items-center gap-2 rounded-control border px-2.5 hover:bg-hover '
        + (isPhone() ? 'h-11 min-w-11 ' : 'h-9 min-w-8 ')
        + (props.iconOnly ? 'justify-center ' : '')
        + (props.selected ? 'bg-active border-selected-ring' : 'border-transparent')))}>
      <Icon src={props.icon} color={props.selected ? color.accent : props.iconColor} />
      {props.iconOnly ? null : <Text class={'text-small ' + (props.selected ? 'font-bold text-primary' : 'font-medium text-foreground-strong')}>{props.label}</Text>}
      {props.count === undefined ? null : <Text class="flex-1 text-right text-meta text-muted-foreground tabular-nums">{props.count}</Text>}
    </View>
  )
}

/** One of a few options, the reference's SegmentedControl: list tabs, appearance choices. */
export function SegmentedControl<T extends string>(props: {
  label: string
  items: readonly { value: T; label: string; icon?: ImageAsset; glyph?: (selected: boolean) => any; testID?: string }[]
  value: T
  change: (value: T) => void
}) {
  return <View role="tablist" accessibilityLabel={props.label} class={lookClass("flex-row gap-0.5 rounded-control bg-muted p-0.5")}>
    {props.items.map(item => <View role="tab" focusable testID={item.testID} accessibilityLabel={item.label} accessibilityState={{ selected: props.value === item.value }}
      onPress={() => props.change(item.value)}
      class={lookClass(focusRing + ' ' + ('flex-1 flex-row gap-1.5 min-h-8 px-2 items-center justify-center rounded-[6px] '
        + (props.value === item.value ? 'bg-card shadow-sm' : 'hover:bg-hover')))}>
      {item.icon ? <Icon src={item.icon} size={14} color={tokenColor(props.value === item.value ? 'foreground-strong' : 'muted-foreground')} /> : null}
      {item.glyph ? item.glyph(props.value === item.value) : null}
      <Text class={'text-small ' + (props.value === item.value ? 'font-semibold text-foreground-strong' : 'text-muted-foreground')}>{item.label}</Text>
    </View>)}
  </View>
}

/** A person's initials on a stable hue, the reference's PersonAvatar without photos. */
export function Avatar(props: { name: string; size?: number }) {
  const hue = () => personHue(props.name)
  const size = () => props.size ?? 40
  return <View class={lookClass(`items-center justify-center rounded-row bg-c-${hue()}/15`)} style={{ width: size(), height: size() }}>
    <Text class={`font-bold text-small text-c-${hue()}`}>{initials(props.name)}</Text>
  </View>
}

/**
 * A tag. An AI suggestion has a dashed edge, a sparkles mark and, outside `compact`, its confidence.
 * `card` is the cards inbox's chip (the reference's `.mail-tag.message-list-tag`): a tinted fill with
 * no edge unless suggested, at most 120pt wide.
 */
export function TagPill(props: { tag: Pick<MailTag, 'name' | 'color' | 'state'> & { score?: number | null }; compact?: boolean; card?: boolean }) {
  const tone = () => tagTone(props.tag.color)
  const suggested = () => props.tag.state === 'suggested'
  return <View testID={props.card ? undefined : 'tag-' + props.tag.name}
    accessibilityLabel={props.card ? (suggested() ? 'Suggested tag: ' : 'Tag: ') + props.tag.name : props.tag.name + (suggested() ? ' (suggested)' : '')}
    class={props.card
      ? `shrink flex-row items-center gap-1 min-w-0 max-w-[120px] min-h-5 px-1.5 rounded-[6px] overflow-hidden bg-${tone()}/12 ` + (suggested() ? `border border-dashed border-${tone()}` : '')
      : `flex-row items-center gap-1 rounded-[6px] border px-1.5 min-h-5 bg-${tone()}/10 border-${tone()}/40 ` + (suggested() ? 'border-dashed' : '')}>
    {suggested() ? <Icon src={icon.sparkles} size={11} color={props.card ? tokenColor(tone()) : undefined} /> : null}
    <Text class={(props.card ? 'shrink min-w-0 ' : '') + `truncate text-meta font-medium text-${tone()}`}>{props.tag.name}</Text>
    {suggested() && !props.compact && !props.card && props.tag.score != null ? <Text class={`text-meta text-${tone()}/80 tabular-nums`}>{Math.round(props.tag.score * 100) + '%'}</Text> : null}
  </View>
}

/** A small status dot: unread mail, connection state. */
export function Dot(props: { tone?: string; size?: number; accessibilityLabel?: string }) {
  const size = () => props.size ?? 7
  // A dot that says something (Unread) names it; a decorative one stays out of the accessibility tree.
  return <View accessibilityLabel={props.accessibilityLabel} role={props.accessibilityLabel ? 'image' : undefined}
    class={'rounded-full ' + (props.tone ?? 'bg-primary')} style={{ width: size(), height: size() }} />
}

/** A key hint, the reference's UKbd. */
export function Kbd(props: { keys: string }) {
  return <View class="min-h-5 min-w-5 items-center justify-center rounded-[5px] border border-border bg-card px-1">
    <Text class="text-tiny font-medium text-muted-foreground">{props.keys}</Text>
  </View>
}
