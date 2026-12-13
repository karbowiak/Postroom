// The reference's .run-item row and StatTile card, shared by Activity's cards.
import { View } from 'nsh'
import { Text } from '../../ui/text'
import type { ImageAsset } from 'nsh/types'
import arrowRight from '../../assets/icons/arrow-right.svg'
import chevronDown from '../../assets/icons/chevron-down.svg'
import chevronUp from '../../assets/icons/chevron-up.svg'
import { toneColor } from '../../data/activity'
import { Icon } from '../../ui/primitives'
import { isPhone, tokenColor, elevation, focusRing } from '../../ui/theme'
import { Meter, ToneBadge } from '../../ui/dashboard'
import { lookClass } from '../../ui/look'

/**
 * One line per entry: icon, name, status, detail, time. On phones the detail takes its own line
 * below, as the reference's narrow grid does.
 */
export function RunRow(props: {
  icon: ImageAsset; tone: string; name: string; status: string; detail?: string; error?: string; end?: any; first?: boolean; testID?: string
  /** Makes the name a link (the reference's Outbox subjects open their draft). */
  press?: () => void
}) {
  const color = () => toneColor[props.tone] ?? props.tone
  const detail = () => (props.detail || props.error) ? <Text class="text-meta text-muted-foreground truncate">
    {props.detail ?? ''}{props.detail && props.error ? ' · ' : ''}{props.error ? <Text class="text-meta text-c-red">{props.error}</Text> : null}
  </Text> : null
  return <View testID={props.testID} class={(props.first ? '' : 'border-t border-border ') + (isPhone() ? 'py-2.5 gap-1' : 'flex-row items-center gap-2 min-h-9')}>
    <View class="flex-row items-center gap-2 min-w-0">
      <Icon src={props.icon} size={15} color={tokenColor(color())} />
      {props.press
        ? <View role="link" focusable accessibilityLabel={props.name} testID={props.testID ? props.testID + '-open' : undefined} onPress={props.press} class={lookClass(focusRing + ' shrink min-w-0 rounded-control hover:bg-hover')}>
          <Text class="text-small font-semibold text-primary truncate">{props.name}</Text>
        </View>
        : <Text class={'text-small font-semibold text-foreground-strong ' + (isPhone() ? 'shrink truncate' : '')}>{props.name}</Text>}
      <ToneBadge label={props.status} tone={color()} />
      {isPhone() ? <><View class="flex-1" />{props.end ?? null}</> : null}
    </View>
    {isPhone()
      ? <View class="pl-6">{detail()}</View>
      : <><View class="flex-1 min-w-0">{detail()}</View>{props.end ?? null}</>}
  </View>
}

export function RowTime(props: { text: string }) {
  return <Text class="text-meta text-muted-foreground tabular-nums">{props.text}</Text>
}

/** The reference's "Show N more" / "Show fewer" link under a list. */
export function ShowMore(props: { open: boolean; hidden: number; toggle: () => void; testID?: string }) {
  return <View role="button" focusable testID={props.testID} accessibilityState={{ expanded: props.open }} onPress={props.toggle}
    class={lookClass(focusRing + ' flex-row items-center gap-1.5 self-start mt-1 h-7 px-2 rounded-control hover:bg-hover')}>
    <Icon src={props.open ? chevronUp : chevronDown} size={14} />
    <Text class="text-small text-muted-foreground">{props.open ? 'Show fewer' : `Show ${props.hidden} more`}</Text>
  </View>
}

/** The reference's StatTile as a card: tone icon and label, a large value, detail, and a meter or a link arrow. */
export function StatCard(props: {
  icon: ImageAsset; tone: string; label: string; value: string; detail?: string; progress?: number; press?: () => void; testID?: string
}) {
  const color = () => toneColor[props.tone] ?? props.tone
  return <View testID={props.testID} role={props.press ? 'link' : undefined} focusable={!!props.press} onPress={props.press}
    accessibilityLabel={`${props.label}: ${props.value}`}
    class={lookClass(focusRing + ' ' + ('min-w-0 gap-1.5 bg-card border border-border rounded-card px-5 py-[18px] ' + elevation.surface() + ' ' + (props.press ? 'hover:border-selected-ring' : '')))}>
    <View class="flex-row items-center gap-2">
      <Icon src={props.icon} size={14} color={tokenColor(color())} />
      <Text class="text-meta font-semibold text-muted-foreground">{props.label}</Text>
    </View>
    <Text class="text-hero font-bold text-foreground-strong tabular-nums tracking-[-0.02em]">{props.value}</Text>
    {/* The link arrow sits inline after the detail, as the reference's stat-detail slot. */}
    {props.detail || props.press ? <View class="flex-row flex-wrap items-center gap-1">
      {/* It wraps inside a narrow tile instead of running past its edge. */}
      {props.detail ? <Text class="shrink min-w-0 text-meta text-muted-foreground">{props.detail}</Text> : null}
      {props.press ? <Icon src={arrowRight} size={12} /> : null}
    </View> : null}
    {props.progress === undefined ? null : <Meter value={props.progress} tone={color()} label={props.label} />}
  </View>
}
