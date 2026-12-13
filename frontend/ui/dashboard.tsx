// Dashboard pieces of the reference's postroom.css (.dashboard, .card, .card-title, .status-pill,
// .setting-row, .stat-tile.stat-card, .meter, .run-item) shared by the MCP and Activity pages.
import { useScrollMemory } from '../state/scroll'
import { useWorkspace } from '../state/workspace'
import { Scroll, View } from 'nsh'
import { Text } from './text'
import type { ImageAsset } from 'nsh/types'
import { Icon } from './primitives'
import { isPhone, tokenColor, elevation } from './theme'
import { lookClass } from './look'

/** The reference's .dashboard: a scrolling column of at most 1180pt, centered. */
export function Dashboard(props: { testID: string; children?: any }) {
  // The page comes back where it was (Activity, MCP).
  const memory = useScrollMemory(useWorkspace().scroll, () => 'dashboard:' + props.testID)
  return <Scroll testID={props.testID} class="flex-1" {...memory}>
    <View class={'w-full max-w-[1180px] self-center gap-3 ' + (isPhone() ? 'px-3.5 pt-4 pb-4' : 'pt-2 pb-6')}>{props.children}</View>
  </Scroll>
}

/** The reference's .card: 18 × 20 padding, card surface, line border, card radius. */
export function Card(props: { class?: string; style?: Record<string, unknown>; testID?: string; children?: any }) {
  return <View testID={props.testID} class={lookClass('min-w-0 bg-card border border-border rounded-card ' + elevation.surface() + ' '
    + (isPhone() ? 'px-4 py-4 ' : 'px-5 py-[18px] ') + (props.class ?? ''))} style={props.style as never}>{props.children}</View>
}

/** The reference's .card-title: a 17pt accent icon and a 14pt heading, with optional trailing content. */
export function CardTitle(props: { icon: ImageAsset; title: string; trailing?: any; children?: any }) {
  return <View class="flex-row flex-wrap items-center gap-2 mb-3.5">
    <Icon src={props.icon} size={17} color={tokenColor('primary')} />
    <Text role="header" class="text-body font-semibold text-foreground-strong">{props.title}</Text>
    {props.children ?? null}
    {props.trailing ? <><View class="flex-1" />{props.trailing}</> : null}
  </View>
}

/** Two columns from 760pt, as .dashboard-grid; `wide` children span both (.dashboard-wide). */
export function DashboardGrid(props: { columns?: string; children?: any; class?: string }) {
  return <View class={'gap-3 ' + (props.class ?? '')} style={{ display: 'grid', gridTemplateColumns: props.columns ?? 'repeat(2, minmax(0, 1fr))' } as never}>
    {props.children}
  </View>
}
export const wide = { gridColumn: '1 / -1' }

/** The reference's .setting-row inside a card: copy beside its control, a line between rows. */
export function FactRow(props: { title: string; description?: string; lines?: string[]; first?: boolean; stacked?: boolean; children?: any; testID?: string }) {
  return <View testID={props.testID} class={(props.stacked ? 'gap-3' : 'flex-row flex-wrap items-center gap-x-5 gap-y-3') + ' py-3.5 '
    + (props.first ? '' : 'border-t border-border')}>
    <View class={props.stacked ? 'gap-0.5' : 'flex-1 min-w-[200px] gap-0.5'}>
      <Text class="text-small font-semibold text-foreground-strong">{props.title}</Text>
      {props.description ? <Text class="text-small text-muted-foreground">{props.description}</Text> : null}
      {(props.lines ?? []).map(line => <Text class="text-small text-muted-foreground">{line}</Text>)}
    </View>
    {props.children ?? null}
  </View>
}

/** The reference's .status-pill: a soft accent pill with a glowing dot; `off` turns it muted. */
export function StatusPill(props: { label: string; off?: boolean; testID?: string }) {
  return <View testID={props.testID} accessibilityLabel={'Status: ' + props.label}
    class={'flex-row items-center gap-2 self-center rounded-full px-2.5 h-6 ' + (props.off ? 'bg-muted' : 'bg-active')}>
    <View class={'w-1.5 h-1.5 rounded-full ' + (props.off ? 'bg-muted-foreground' : 'bg-primary')}
      style={{ boxShadow: `0 0 0 3px ${props.off ? 'transparent' : 'color-mix(in oklab, ' + tokenColor('primary') + ' 16%, transparent)'}` }} />
    <Text class={'text-meta font-semibold ' + (props.off ? 'text-muted-foreground' : 'text-primary')}>{props.label}</Text>
  </View>
}

/** The reference's .run-status: a capitalised pill in the row's tone at 15%. */
export function ToneBadge(props: { label: string; tone: string }) {
  return <View class={`self-center rounded-full px-2 h-5 justify-center bg-${props.tone}/15`}>
    <Text class={`text-label font-semibold text-${props.tone}`}>{props.label}</Text>
  </View>
}

/** The reference's .meter: a 6pt track filled to `value` (0–100) in the tone. */
export function Meter(props: { value: number; tone: string; label: string }) {
  return <View role="progressbar" accessibilityLabel={props.label} accessibilityValue={{ min: 0, max: 100, now: Math.round(props.value) }}
    class="h-1.5 mt-1.5 rounded-full bg-muted overflow-hidden">
    <View class={`h-full rounded-full bg-${props.tone}`} style={{ width: `${Math.min(100, Math.max(0, props.value))}%` }} />
  </View>
}
