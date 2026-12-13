// Layout pieces shared by the views: the left side navigation column, stat tiles, empty states and
// skeletons. They follow the reference's SideNav, StatTile, MailListEmpty and RowSkeleton. Settings
// groups and rows are in features/settings/kit.tsx; dashboard cards are in ui/dashboard.tsx.
import { Scroll, View } from 'nsh'
import { Text } from './text'
import type { ImageAsset } from 'nsh/types'
import { Icon, NavButton } from './primitives'
import { layout, tokenColor, elevation, focusRing } from './theme'
import { lookClass } from './look'

/** The left column of Mail, Calendar, Contacts and Settings: a title, a subtitle, then sections. */
export function SideNav(props: { title: string; subtitle?: string; children?: any; footer?: any; testID?: string; width?: number }) {
  return <View testID={props.testID} class="shrink-0 pt-3" style={{ width: props.width ?? layout.sidebarWidth }}>
    <View class="px-2.5 pb-4 gap-0.5">
      <Text class="text-body font-semibold text-foreground-strong">{props.title}</Text>
      {props.subtitle ? <Text class="text-small text-muted-foreground truncate">{props.subtitle}</Text> : null}
    </View>
    <Scroll class="flex-1"><View class="gap-0.5 pr-1">{props.children}</View></Scroll>
    {props.footer ?? null}
  </View>
}

/** A labelled group in a SideNav: an uppercase label with an optional action, then items. */
export function SideNavSection(props: { label?: string; action?: any; children?: any }) {
  return <View class="gap-0.5 mb-4">
    {props.label ? <View class="flex-row items-center ml-2.5 mb-1 min-h-6">
      <Text role="header" accessibilityLevel={3} class="flex-1 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">{props.label}</Text>
      {props.action ?? null}
    </View> : null}
    {props.children}
  </View>
}

/** One SideNav entry. `tone` is a token name for its icon, `swatch` a color dot in place of an icon. */
export function SideNavItem(props: { label: string; icon?: ImageAsset; tone?: string; swatch?: string; count?: number; selected?: boolean; testID?: string; press: () => void }) {
  if (props.swatch) {
    return <View role="button" focusable testID={props.testID} accessibilityLabel={props.label} accessibilityState={{ selected: !!props.selected }}
      onPress={props.press} class={lookClass(focusRing + ' ' + ('flex-row items-center gap-2.5 min-h-9 px-2.5 rounded-control border hover:bg-hover '
        + (props.selected ? 'bg-active border-selected-ring' : 'border-transparent')))}>
      <View class="w-3 h-3 rounded-[4px]" style={{ backgroundColor: props.swatch }} />
      <Text class="flex-1 text-small font-medium text-foreground-strong truncate">{props.label}</Text>
      {props.count === undefined ? null : <Text class="text-meta text-muted-foreground tabular-nums">{props.count}</Text>}
    </View>
  }
  return <NavButton testID={props.testID} label={props.label} icon={props.icon!} iconColor={props.tone ? tokenColor(props.tone) : undefined}
    selected={props.selected} count={props.count} press={props.press} />
}

/** A headline number with a label and detail, the reference's StatTile. */
export function StatTile(props: { label: string; value: string; detail?: string; icon?: ImageAsset; tone?: string; progress?: number; press?: () => void; testID?: string }) {
  return <View testID={props.testID} role={props.press ? 'button' : undefined} focusable={!!props.press} accessibilityLabel={props.press ? props.label : undefined} onPress={props.press}
    class={lookClass((props.press ? focusRing + ' ' : '') + ('flex-1 min-w-[160px] gap-2 rounded-card border border-border bg-card p-4 ' + elevation.surface() + ' ' + (props.press ? 'hover:bg-hover' : '')))}>
    <View class="flex-row items-center gap-2">
      {props.icon ? <Icon src={props.icon} size={14} color={tokenColor(props.tone ?? 'primary')} /> : null}
      <Text class="text-small font-medium text-foreground">{props.label}</Text>
    </View>
    <Text class="text-display font-bold text-foreground-strong tabular-nums">{props.value}</Text>
    {props.detail ? <Text class="text-small text-muted-foreground">{props.detail}</Text> : null}
    {props.progress === undefined ? null : <View class="h-1.5 rounded-full bg-muted overflow-hidden">
      <View class="h-full rounded-full bg-primary" style={{ width: `${Math.round(Math.min(1, Math.max(0, props.progress)) * 100)}%` }} />
    </View>}
  </View>
}

const emptyToneBg: Record<string, string> = {
  primary: 'bg-primary/12',
  'c-red': 'bg-c-red/12',
}

/** A centered empty state: an icon in a soft tile (or tinted circle with `tone`), a title and a line of help. */
export function EmptyState(props: { title: string; description?: string; icon?: ImageAsset; tone?: string; action?: any; testID?: string }) {
  return <View testID={props.testID} class="flex-1 items-center justify-center gap-2 p-8">
    {props.icon ? props.tone
      ? <View class={'w-14 h-14 rounded-full items-center justify-center mb-2 ' + (emptyToneBg[props.tone] ?? 'bg-muted')}>
        <Icon src={props.icon} size={24} color={tokenColor(props.tone)} />
      </View>
      : <View class={lookClass("w-12 h-12 rounded-card bg-muted items-center justify-center mb-1")}><Icon src={props.icon} size={22} /></View> : null}
    <Text class={(props.tone ? 'text-title' : 'text-heading') + ' font-semibold text-foreground-strong text-center'}>{props.title}</Text>
    {props.description ? <Text class={'text-small text-muted-foreground text-center ' + (props.tone ? 'max-w-[300px]' : 'max-w-[360px]')}>{props.description}</Text> : null}
    {props.action ?? null}
  </View>
}

/** Placeholder rows while data loads, the reference's RowSkeleton. */
export function Skeleton(props: { rows?: number; lines?: number; avatar?: boolean }) {
  return <View accessibilityLabel="Loading" accessibilityState={{ busy: true }} accessibilityLiveRegion="polite" class="gap-4 p-4">
    {Array.from({ length: props.rows ?? 6 }, () => <View class={lookClass("flex-row gap-3 animate-pulse motion-reduce:animate-none")}>
      {props.avatar === false ? null : <View class={lookClass("w-9 h-9 rounded-row bg-muted")} />}
      <View class="flex-1 gap-2">
        {Array.from({ length: props.lines ?? 2 }, (_, i) => <View class="h-3 rounded-full bg-muted" style={{ width: i === 0 ? '55%' : '85%' }} />)}
      </View>
    </View>)}
  </View>
}
