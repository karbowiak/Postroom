// The settings building blocks: SettingsGroup, SettingsRow, AutosaveStatus, ChoiceCard, Disclosure,
// and LoadError. Stateful hooks live in features/settings/hooks.ts (re-exported here for callers).
import { signal, View } from 'nsh'
import { Text } from '../../ui/text'
import type { ImageAsset } from 'nsh/types'
import { errorMessage } from '../../api/errors'
import { Button } from '../../ui/controls'
import { Icon, SegmentedControl } from '../../ui/primitives'
import { isPhone, tokenColor, focusRing } from '../../ui/theme'
import type { AutosaveSource } from './hooks'
import { si } from './icons'
import { lookClass } from '../../ui/look'

export { useAutosave, useDraft, useSettingsAction } from './hooks'
export type { AutosaveSource, AutosaveState } from './hooks'

/** The quiet save state of an autosaved group, beside its title. */
export function AutosaveStatus(props: { autosave: AutosaveSource }) {
  const state = () => props.autosave.state()
  return <View accessibilityLiveRegion="polite" class="flex-row items-center gap-1.5 min-h-6 shrink">
    {state() === 'saving' ? <>
      <Icon src={si['loader-circle']} size={14} /><Text class="text-meta text-muted-foreground">Saving…</Text>
    </> : state() === 'saved' ? <>
      <Icon src={si.check} size={14} color={tokenColor('primary')} /><Text class="text-meta text-muted-foreground">Saved</Text>
    </> : state() === 'error' ? <>
      <Icon src={si['circle-alert']} size={14} color={tokenColor('c-red')} />
      <Text class="text-meta text-c-red shrink">{props.autosave.error()}</Text>
      <Button label="Retry" size="xs" variant="soft" tone="error" press={() => props.autosave.retry()} />
    </> : null}
  </View>
}

/** A settings heading over one rounded list of rows, the reference's SettingsGroup. */
export function SettingsGroup(props: {
  title: string; description?: string; actions?: any; autosave?: AutosaveSource; padded?: boolean; children?: any; testID?: string
  /** Content between the heading and the list (a notice). */
  lead?: any
  /** Keeps the title for assistive tech only, as the reference's title-hidden: for a group that repeats the page title. */
  titleHidden?: boolean
}) {
  return <View testID={props.testID} accessibilityLabel={props.title} class="gap-2">
    {props.description || props.actions ? <View class={'px-1 gap-3 ' + (isPhone() ? '' : 'flex-row items-center')}>
      <View class="flex-1 gap-1 min-w-0">
        {props.titleHidden ? null : <Text class="text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">{props.title}</Text>}
        {props.description ? <Text class="text-small text-muted-foreground leading-[1.6] max-w-[620px]">{props.description}</Text> : null}
      </View>
      {props.autosave ? <AutosaveStatus autosave={props.autosave} /> : null}
      {props.actions ?? null}
    </View> : props.titleHidden && !props.autosave ? null : <View class="flex-row items-end gap-3 px-1">
      {props.titleHidden ? <View class="flex-1" /> : <Text class="flex-1 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">{props.title}</Text>}
      {props.autosave ? <AutosaveStatus autosave={props.autosave} /> : null}
    </View>}
    {props.lead ?? null}
    <View class={lookClass('rounded-card border border-border bg-card overflow-hidden ' + (props.padded ? 'p-4 gap-3' : 'px-4'))}>
      {/* Rows draw a line above themselves; the first one's is tucked under the card's edge. */}
      <View class={props.padded ? 'gap-3' : 'mt-[-1px]'}>{props.children}</View>
    </View>
  </View>
}

/** One setting: a title and description beside its control, the reference's SettingsRow. */
export function SettingsRow(props: {
  title?: string; description?: string; error?: string; stacked?: boolean; children?: any; testID?: string
  /** Extra description content (a link, a badge). */
  extra?: any
  /** A row with one switch toggles it from anywhere on the row. */
  toggle?: () => void
}) {
  const stacked = () => props.stacked || isPhone()
  const copy = () => props.title !== undefined || props.description || props.error || props.extra
  // The row takes the pointer for its switch; the switch stays the one Tab stop.
  return <View testID={props.testID} onPress={props.toggle ? () => props.toggle!() : undefined} focusable={props.toggle ? false : undefined}
    class={'border-t border-border py-3.5 gap-3 ' + (stacked() ? '' : 'flex-row flex-wrap items-center justify-between')}>
    {copy() ? <View class={'gap-0.5 ' + (stacked() ? '' : 'flex-1 min-w-[200px]')}>
      {props.title !== undefined ? <Text class="text-body font-semibold text-foreground-strong">{props.title}</Text> : null}
      {props.description ? <Text class="text-meta text-muted-foreground leading-[1.5]">{props.description}</Text> : null}
      {props.extra ?? null}
      {props.error ? <Text role="alert" class="text-meta text-c-red">{props.error}</Text> : null}
    </View> : null}
    {props.children}
  </View>
}

/** A collapsible detail block inside a settings group. */
export function Disclosure(props: { label: string; children?: any; defaultOpen?: boolean; class?: string }) {
  const open = signal(props.defaultOpen ?? false)
  return <View class={'border-t border-border py-3 gap-2 ' + (props.class ?? '')}>
    <View role="button" focusable accessibilityState={{ expanded: open() }} onPress={() => open.set(!open())} class={focusRing + ' flex-row items-center gap-1.5 self-start'}>
      <Icon src={open() ? si['arrow-down'] : si['arrow-right']} size={13} />
      <Text class="text-small text-muted-foreground">{props.label}</Text>
    </View>
    {open() ? props.children : null}
  </View>
}

/** A row of actions under a form's last field, `.setting-row-actions`. */
export function RowActions(props: { children?: any }) {
  return <View class="flex-row flex-wrap justify-end gap-2 pt-0.5 pb-3.5">{props.children}</View>
}

/** A short note under a group or between rows, `.settings-note`. */
export function Note(props: { children?: any; class?: string }) {
  return <Text class={'text-meta text-muted-foreground leading-[1.7] max-w-[620px] ' + (props.class ?? '')}>{props.children}</Text>
}

/** A selectable card in a grid (schemes, fonts, providers), the reference's RadioGroupItem cards. */
export function ChoiceCard(props: { label: string; selected: boolean; press: () => void; children?: any; class?: string; style?: any; testID?: string }) {
  return <View role="radio" focusable testID={props.testID} accessibilityLabel={props.label} accessibilityState={{ selected: props.selected, checked: props.selected }}
    onPress={props.press} style={props.style}
    class={lookClass(focusRing + ' ' + ('rounded-card border bg-card p-2 gap-2 hover:border-selected-ring '
      + (props.selected ? 'border-primary ring-[3px] ring-selected-ring' : 'border-border') + ' ' + (props.class ?? '')))}>
    {props.children}
  </View>
}

/** A label with a check when chosen, the reference's `<strong>Name <check/></strong>` in cards. */
export function ChoiceTitle(props: { label: string; selected: boolean }) {
  return <View class="flex-row items-center gap-1.5">
    <Text class="text-small font-semibold text-foreground-strong truncate">{props.label}</Text>
    {props.selected ? <Icon src={si.check} size={14} color={tokenColor('primary')} /> : null}
  </View>
}

export const GlyphSegments = SegmentedControl

/** An icon in a soft tinted tile, as section headers and account cards draw them. */
export function IconTile(props: { icon: ImageAsset; tone: string; size?: number }) {
  const size = () => props.size ?? 40
  return <View class={lookClass(`items-center justify-center rounded-row bg-${props.tone}/15`)} style={{ width: size(), height: size() }}>
    <Icon src={props.icon} size={Math.round(size() / 2)} color={tokenColor(props.tone)} />
  </View>
}

/** A label and value list, `.setting-facts`. */
export function Facts(props: { items: { label: string; value: string | number }[] }) {
  return <View>
    {props.items.map((item, i) => <View class={'flex-row gap-4 py-3 ' + (i ? 'border-t border-border' : '')}>
      <Text class="w-[160px] text-small text-muted-foreground">{item.label}</Text>
      <Text class="flex-1 text-small text-foreground-strong">{String(item.value)}</Text>
    </View>)}
  </View>
}

/** A query's failure as a notice with a retry, for sections whose data did not load. */
export function LoadError(props: { error: unknown; retry: () => void; title?: string }) {
  return <View role="alert" class={lookClass("flex-row items-center gap-3 rounded-card p-4 bg-c-red/10")}>
    <Icon src={si['circle-alert']} size={18} color={tokenColor('c-red')} />
    <View class="flex-1 gap-1">
      <Text class="text-body font-medium text-c-red">{props.title ?? 'Could not load these settings'}</Text>
      <Text class="text-small text-c-red">{errorMessage(props.error, 'The request failed.')}</Text>
    </View>
    <Button label="Retry" size="sm" variant="soft" tone="error" press={props.retry} />
  </View>
}
