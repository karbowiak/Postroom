// Actions on one thing (a message, a folder, an event, a person), in two presentations: on the
// desktops and the web a right click opens them as a menu at the pointer; on phones they slide up
// from the bottom as a sheet, as Discord's do. An action that destroys something can ask first.
import { signal, View } from 'nsh'
import { Text } from './text'
import type { ImageAsset } from 'nsh/types'
import { ContextMenu, MenuItem, MenuSeparator, Sheet, Submenu } from 'nsh/base'
import check from '../assets/icons/check.svg'
import chevronLeft from '../assets/icons/chevron-left.svg'
import chevronRight from '../assets/icons/chevron-right.svg'
import { ConfirmModal } from './Modal'
import { Icon } from './primitives'
import { isPhone, tokenColor, focusRing, focusRingInset, scrim } from './theme'
import { lookClass } from './look'

export interface Action {
  id: string
  label: string
  icon?: ImageAsset
  /** The icon's theme token (`c-blue`); destructive actions are red. */
  tone?: string
  destructive?: boolean
  disabled?: boolean
  checked?: boolean
  /** Ask before running it. */
  confirm?: { title: string; description?: string; label: string }
  /** A submenu: its choices, in groups (a section heading each, optional). Choosing one selects its id. */
  items?: { heading?: string; actions: Action[] }[]
}

/** Groups of actions, drawn with separators between them; `false` and `null` entries are left out. */
export type ActionGroups = (Action | false | null | undefined)[][]

export interface ActionSpec {
  /** What the actions are about: the sheet's heading. */
  title: string
  subtitle?: string
  groups: ActionGroups
  select: (id: string) => void
  /** Items get `${testID}-item-${id}`. */
  testID?: string
}

export const actionGroups = (groups: ActionGroups): Action[][] =>
  groups.map(group => group.filter((action): action is Action => !!action)).filter(group => group.length > 0)

const iconColor = (action: Action) => tokenColor(action.destructive ? 'c-red' : action.tone ?? 'muted-foreground')

/** A popup menu's items: icon, label and check, separators between groups (Menu and ContextMenu). */
export function PopupItems(props: { groups: Action[][]; select: (id: string) => void; testID?: string }) {
  const row = (action: Action, trailing?: any) => <>
    {action.icon ? <Icon src={action.icon} size={15} color={iconColor(action)} /> : null}
    <Text class={'flex-1 text-small ' + (action.destructive ? 'text-c-red' : 'text-foreground-strong')}>{action.label}</Text>
    {trailing ?? (action.checked ? <Icon src={check} size={14} color={tokenColor('primary')} /> : null)}
  </>
  const itemClass = 'flex-row items-center gap-2.5 min-h-8 px-2.5 rounded-[6px] focus:bg-hover hover:bg-hover disabled:opacity-50'
  const item = (action: Action) => <MenuItem testID={props.testID ? `${props.testID}-item-${action.id}` : undefined}
    disabled={action.disabled} destructive={action.destructive} checked={action.checked ?? null} accessibilityLabel={action.label}
    onSelect={() => props.select(action.id)} class={itemClass}>{row(action)}</MenuItem>
  return <>
    {props.groups.map((group, index) => <>
      {index > 0 ? <MenuSeparator class="h-px my-1 mx-1 bg-border" /> : null}
      {group.map(action => action.items
        ? <Submenu disabled={action.disabled}
          trigger={<View testID={props.testID ? `${props.testID}-item-${action.id}` : undefined} accessibilityLabel={action.label} class={itemClass}>
            {row(action, <Icon src={chevronRight} size={13} />)}
          </View>}>
          {action.items.map((section, sectionIndex) => <>
            {sectionIndex > 0 ? <MenuSeparator class="h-px my-1 mx-1 bg-border" /> : null}
            {section.heading ? <Text class="px-2.5 pt-1.5 pb-1 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">{section.heading}</Text> : null}
            {section.actions.map(item)}
          </>)}
        </Submenu>
        : item(action))}
    </>)}
  </>
}

export const popupClass = 'min-w-[220px] bg-card rounded-control border border-border shadow-2xl p-1 transition-all duration-100 motion-reduce:transition-none'
export const popupStartingClass = 'opacity-0 scale-[0.97]'

/**
 * The actions as a sheet at the bottom of the screen: a grabber, the heading, then each group as a
 * rounded block of large rows. A swipe down, the backdrop or a choice closes it.
 */
export function ActionSheet(props: { open: boolean; close: () => void; title?: string; subtitle?: string; groups: Action[][]; select: (id: string) => void; testID?: string }) {
  /** The submenu the sheet shows in place of its own list, with a Back row. */
  const sub = signal<Action | null>(null)
  const close = () => { sub.set(null); props.close() }
  const groups = (): { heading?: string; actions: Action[] }[] => sub()
    ? sub()!.items!
    : props.groups.map(actions => ({ actions }))
  const row = (action: Action, index: number) => <View role="button" focusable={!action.disabled} disabled={action.disabled} testID={props.testID ? `${props.testID}-item-${action.id}` : undefined}
    accessibilityLabel={action.label} accessibilityState={{ disabled: !!action.disabled, checked: action.checked }}
    onPress={action.disabled ? undefined : action.items ? () => sub.set(action) : () => { close(); props.select(action.id) }}
    class={focusRingInset + ' ' + ('flex-row items-center gap-3.5 min-h-[52px] px-4 active:bg-hover ' + (index > 0 ? 'border-t border-border ' : '') + (action.disabled ? 'opacity-50' : ''))}>
    {action.icon ? <Icon src={action.icon} size={19} color={iconColor(action)} /> : null}
    <Text class={'flex-1 text-body font-medium ' + (action.destructive ? 'text-c-red' : 'text-foreground-strong')}>{action.label}</Text>
    {action.items ? <Icon src={chevronRight} size={16} /> : action.checked ? <Icon src={check} size={17} color={tokenColor('primary')} /> : null}
  </View>
  return <Sheet open={props.open} side="bottom" closeOnSwipe grabber testID={props.testID} accessibilityLabel={props.title ?? 'Actions'}
    onOpenChange={event => { if (!event.open) close() }}
    backdropClass={scrim.sheet} backdropStyle={scrim.style}
    grabberClass="self-center w-10 h-1.5 mt-2 mb-1 rounded-full bg-muted-foreground/40"
    popupClass={lookClass("bg-background rounded-t-[22px] border-t border-border shadow-2xl px-3 pb-8")}>
    {sub()
      ? <View role="button" focusable accessibilityLabel="Back" onPress={() => sub.set(null)} class={focusRing + ' flex-row items-center gap-2 px-2 pt-2 pb-3'}>
        <Icon src={chevronLeft} size={18} />
        <Text class="text-lead font-semibold text-foreground-strong truncate">{sub()!.label}</Text>
      </View>
      : props.title ? <View class="px-2 pt-2 pb-3 gap-0.5">
        <Text class="text-lead font-semibold text-foreground-strong truncate">{props.title}</Text>
        {props.subtitle ? <Text class="text-small text-muted-foreground truncate">{props.subtitle}</Text> : null}
      </View> : <View class="h-2" />}
    <View class="gap-3">
      {groups().map(group => <View class="gap-1.5">
        {group.heading ? <Text class="px-2 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">{group.heading}</Text> : null}
        <View class="bg-card rounded-[14px] border border-border overflow-hidden">{group.actions.map(row)}</View>
      </View>)}
    </View>
  </Sheet>
}

/** Asks before a destructive action runs. */
function ConfirmAction(props: { action: Action | null; close: () => void; run: (id: string) => void }) {
  const confirm = () => props.action?.confirm
  return <ConfirmModal open={!!props.action} close={props.close} title={confirm()?.title} description={confirm()?.description} testID="action-confirm"
    confirmTestID="action-confirm-run" label={confirm()?.label ?? 'Confirm'} confirm={() => { const id = props.action!.id; props.close(); props.run(id) }} />
}

/**
 * Actions on a row. `Wrap` around the row gives it a right-click menu on the desktops and the web;
 * on phones a long press calls `openSheet` (the row sets `onLongPress` itself, since a long press
 * reaches only the view pressed), and `Wrap` holds the sheet.
 */
export function rowActions(spec: () => ActionSpec) {
  const sheet = signal(false)
  const confirming = signal<Action | null>(null)
  const choose = (id: string) => {
    const action = actionGroups(spec().groups).flat().flatMap(item => [item, ...(item.items ?? []).flatMap(section => section.actions)]).find(item => item.id === id)
    if (action?.confirm) confirming.set(action)
    else spec().select(id)
  }
  function Wrap(props: { children?: any; class?: string }) {
    return <>
      {isPhone()
        ? props.children
        : <ContextMenu class={props.class} popupClass={lookClass(popupClass)} popupStartingClass={popupStartingClass} trigger={props.children}>
          <PopupItems groups={actionGroups(spec().groups)} select={choose} testID={spec().testID} />
        </ContextMenu>}
      {isPhone() ? <ActionSheet open={sheet()} close={() => sheet.set(false)} title={spec().title} subtitle={spec().subtitle}
        groups={actionGroups(spec().groups)} select={choose} testID={spec().testID ? spec().testID + '-sheet' : undefined} /> : null}
      {confirming() ? <ConfirmAction action={confirming()} close={() => confirming.set(null)} run={id => spec().select(id)} /> : null}
    </>
  }
  return { Wrap, openSheet: () => sheet.set(true), choose }
}
