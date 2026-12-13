// Controls styled as the reference's Nuxt UI (primary emerald, neutral zinc): buttons, badges,
// alerts, fields, switches, selects, menus and the modal. They wrap nsh/base behavior, which has
// no look of its own, and take `class` to append classes (later classes win).
import { colorScheme, context, signal, View } from 'nsh'
import { Text } from './text'
import type { AutoComplete, ImageAsset, InputRef, KeyboardType, ViewRef } from 'nsh/types'
import { Checkbox as BaseCheckbox, Input, Menu as BaseMenu, Select as BaseSelect, Switch as BaseSwitch } from 'nsh/base'
import { noteTrigger, openModals, recentTrigger, restoreFocus } from './focus'
import { icon } from './icons'
import { ActionSheet, PopupItems, popupClass, popupStartingClass } from './actions'
import type { Action } from './actions'
import { Icon } from './primitives'
import { isPhone, tokenColor, focusRing } from './theme'
import { lookClass } from './look'
import { tip } from './tooltip'

export { noteTrigger, openModals, recentTrigger, restoreFocus }

export type Tone = 'primary' | 'neutral' | 'error' | 'warning' | 'success' | 'info'
export type Variant = 'solid' | 'soft' | 'outline' | 'ghost' | 'link'

/** The theme token of a tone: success and info map onto palette hues, as Nuxt UI's colors do. */
export const toneToken: Record<Tone, string> = {
  primary: 'primary', neutral: 'foreground-strong', error: 'c-red', warning: 'c-yellow', success: 'c-green', info: 'c-blue',
}

function variantClass(tone: Tone, variant: Variant) {
  const t = toneToken[tone]
  if (variant === 'solid') return tone === 'neutral' ? 'bg-foreground-strong border-transparent' : `bg-${t} border-transparent`
  if (variant === 'soft') return tone === 'neutral' ? 'bg-muted border-transparent hover:bg-hover' : `bg-${t}/12 border-transparent hover:bg-${t}/20`
  if (variant === 'outline') return tone === 'neutral' ? 'bg-card border-border hover:bg-hover' : `bg-transparent border-${t}/40 hover:bg-${t}/10`
  return 'bg-transparent border-transparent hover:bg-hover'
}

function variantText(tone: Tone, variant: Variant) {
  if (variant === 'solid') return tone === 'neutral' ? 'text-card' : 'text-primary-foreground'
  return tone === 'neutral' ? 'text-foreground-strong' : `text-${toneToken[tone]}`
}

// Heights are minimums, so a label in a large text size grows its button instead of being clipped.
const sizes = { xs: 'min-h-6 px-1.5 gap-1', sm: 'min-h-7 px-2 gap-1.5', md: 'min-h-8 px-2.5 gap-1.5', lg: 'min-h-9 px-3 gap-2' } as const
const textSizes = { xs: 'text-meta', sm: 'text-small', md: 'text-small', lg: 'text-body' } as const
const iconSizes = { xs: 13, sm: 14, md: 16, lg: 17 } as const

/**
 * The reference's UButton. Icon-only when it has no label; `accessibilityLabel` then names it, and
 * shows on hover. `keys`, the shortcut that does the same, shows on hover with the name.
 */
export function Button(props: {
  label?: string; icon?: ImageAsset; trailingIcon?: ImageAsset; tone?: Tone; variant?: Variant; size?: keyof typeof sizes
  disabled?: boolean; loading?: boolean; selected?: boolean; accessibilityLabel?: string; testID?: string; class?: string; press?: () => void
  ref?: (ref: ViewRef) => void; keys?: string
}) {
  const tone = () => props.tone ?? 'primary'
  const variant = () => props.variant ?? 'solid'
  const size = () => props.size ?? 'md'
  const iconColor = () => variant() === 'solid' ? tokenColor(tone() === 'neutral' ? 'card' : 'primary-foreground') : tokenColor(toneToken[tone()])
  const busy = () => props.disabled || props.loading
  let ref: ViewRef | undefined
  return <View ref={r => { ref = r; props.ref?.(r) }} role="button" focusable={!busy()} testID={props.testID} accessibilityLabel={props.accessibilityLabel ?? props.label}
    tooltip={props.label && !props.keys ? undefined : tip(props.accessibilityLabel ?? props.label, undefined, props.keys)}
    accessibilityState={{ disabled: !!busy(), selected: props.selected, busy: !!props.loading }} disabled={busy()} onPress={() => { noteTrigger(ref); props.press?.() }}
    class={lookClass(focusRing + ' ' + (`flex-row items-center justify-center rounded-control border ${props.label ? sizes[size()] : sizes[size()].replace('min-h-', 'h-')} ${variantClass(tone(), variant())} `
      + 'disabled:opacity-50 ' + (props.label ? '' : 'aspect-square px-0 ') + (props.class ?? '')))}>
    {props.icon ? <Icon src={props.icon} size={iconSizes[size()]} color={iconColor()} /> : null}
    {props.label ? <Text class={`${textSizes[size()]} font-medium ${variantText(tone(), variant())} ${variant() === 'link' ? 'underline' : ''}`}>{props.loading ? props.label + '…' : props.label}</Text> : null}
    {props.trailingIcon ? <Icon src={props.trailingIcon} size={iconSizes[size()]} color={iconColor()} /> : null}
  </View>
}

/** The reference's UBadge: a status label such as Success, Failed or Default. */
export function Badge(props: { label: string; tone?: Tone; variant?: 'soft' | 'outline' | 'solid'; size?: 'sm' | 'md'; icon?: ImageAsset; class?: string }) {
  const t = () => toneToken[props.tone ?? 'neutral']
  const variant = () => props.variant ?? 'soft'
  const neutral = () => (props.tone ?? 'neutral') === 'neutral'
  const box = () => variant() === 'solid' ? `bg-${t()}` : variant() === 'outline' ? `border border-${neutral() ? 'border' : t() + '/40'}` : neutral() ? 'bg-muted' : `bg-${t()}/12`
  const ink = () => variant() === 'solid' ? (neutral() ? 'text-card' : 'text-primary-foreground') : neutral() ? 'text-muted-foreground' : `text-${t()}`
  const iconColor = () => variant() === 'solid' ? tokenColor(neutral() ? 'card' : 'primary-foreground') : tokenColor(neutral() ? 'muted-foreground' : t())
  return <View class={`flex-row items-center gap-1 self-start rounded-[6px] ${props.size === 'md' ? 'min-h-6 px-2' : 'min-h-5 px-1.5'} ${box()} ${props.class ?? ''}`}>
    {props.icon ? <Icon src={props.icon} size={12} color={iconColor()} /> : null}
    <Text class={`text-meta font-medium ${ink()}`}>{props.label}</Text>
  </View>
}

/** The reference's soft UAlert: a notice inside a pane or form. */
export function Alert(props: { title: string; description?: string; tone?: Tone; icon?: ImageAsset; actions?: any; class?: string; testID?: string }) {
  const t = () => toneToken[props.tone ?? 'info']
  return <View testID={props.testID} role="alert" class={lookClass(`flex-row gap-3 rounded-card p-4 bg-${t()}/10 ${props.class ?? ''}`)}>
    {props.icon ? <Icon src={props.icon} size={18} color={tokenColor(t())} /> : null}
    <View class="flex-1 gap-1">
      <Text class={`text-body font-medium text-${t()}`}>{props.title}</Text>
      {props.description ? <Text class={`text-small text-${t()}`}>{props.description}</Text> : null}
    </View>
    {props.actions ?? null}
  </View>
}

/** What a Field tells the control inside it: its label (the control's accessible name), and the line under it. */
type FieldInfo = { label?: string; invalid: boolean; note?: string; noteRef: () => ViewRef | null }
const FieldContext = context<FieldInfo | null>(null)
/** The Field around a custom control (recipients, a picker): its label is the control's accessible name. */
export const useField = () => FieldContext()

/**
 * A labelled field, the reference's UFormField: label, control, then description or error. The
 * control inside (TextField, Select) takes the label as its accessible name, and the error or the
 * description as its description, so a screen reader reads "Folder name, text field, Use a name…".
 */
export function Field(props: { label?: string; description?: string; error?: string; required?: boolean; children?: any; class?: string }) {
  const noteRef = signal<ViewRef | null>(null)
  const info: FieldInfo = {
    get label() { return props.label ? props.label + (props.required ? ', required' : '') : undefined },
    get invalid() { return !!props.error },
    get note() { return props.error || props.description || undefined },
    noteRef: () => noteRef(),
  }
  return <View class={'gap-1.5 ' + (props.class ?? '')}>
    {props.label ? <Text class="text-small font-medium text-foreground-strong" importantForAccessibility="no">{props.label + (props.required ? ' *' : '')}</Text> : null}
    <FieldContext.Provider value={info}>{props.children}</FieldContext.Provider>
    {props.error ? <Text ref={ref => noteRef.set(ref)} role="alert" class="text-meta text-c-red">{props.error}</Text>
      : props.description ? <Text ref={ref => noteRef.set(ref)} class="text-meta text-muted-foreground">{props.description}</Text> : null}
  </View>
}

/** Shared light/dark color-mode toggle button. */
export function ColorModeButton(props: { testID?: string; press: (next: 'light' | 'dark') => void }) {
  const dark = () => colorScheme() === 'dark'
  return <Button testID={props.testID} icon={dark() ? icon.moon : icon.sun} variant="ghost" tone="neutral"
    accessibilityLabel={dark() ? 'Use light mode' : 'Use dark mode'} press={() => props.press(dark() ? 'light' : 'dark')} />
}

/** The reference's UInput (and UTextarea with `multiline`). Inside a Field it is named by the Field's label. */
export function TextField(props: {
  value: string; change: (value: string) => void; placeholder?: string; icon?: ImageAsset; multiline?: boolean; masked?: boolean
  invalid?: boolean; disabled?: boolean; readonly?: boolean; accessibilityLabel?: string; testID?: string; class?: string
  submit?: () => void; submitBehavior?: 'blurAndSubmit' | 'submit'; returnKeyType?: 'next' | 'go' | 'done'
  autoComplete?: AutoComplete; keyboardType?: KeyboardType; autoFocus?: boolean; autoCapitalize?: 'none' | 'sentences' | 'words' | 'characters'; autoCorrect?: boolean
  ref?: (ref: InputRef) => void
  trailing?: any
  /** Classes of the text itself (a notes field's reading size), after the defaults. */
  inputClass?: string
}) {
  const field = FieldContext()
  const invalid = () => !!props.invalid || !!field?.invalid
  return <View class={lookClass(`flex-row ${props.multiline ? 'items-start py-1.5' : 'items-center min-h-9'} gap-2 rounded-control border bg-card px-2.5 `
    + (invalid() ? 'border-c-red ' : 'border-input focus-within:border-primary ')
    + (props.disabled ? 'opacity-60 ' : props.readonly ? 'bg-muted ' : '')
    + (props.class ?? ''))}>
    {props.icon ? <Icon src={props.icon} size={15} /> : null}
    <Input ref={r => props.ref?.(r)} testID={props.testID} accessibilityLabel={props.accessibilityLabel ?? field?.label ?? props.placeholder} value={props.value}
      accessibilityDescription={field?.note} accessibilityDescribedBy={field?.noteRef() ?? null} accessibilityState={{ invalid: invalid() }}
      placeholder={props.placeholder} multiline={props.multiline} masked={props.masked} readonly={props.readonly ?? props.disabled}
      autoComplete={props.autoComplete} keyboardType={props.keyboardType} autoFocus={props.autoFocus}
      autoCapitalize={props.autoCapitalize} autoCorrect={props.autoCorrect} returnKeyType={props.returnKeyType} submitBehavior={props.submitBehavior}
      onChange={event => props.change(event.value)} onSubmit={() => props.submit?.()}
      class={lookClass('flex-1 text-body text-foreground-strong bg-transparent border-0 ' + (props.multiline ? 'min-h-24 ' : 'min-h-8 ') + (props.inputClass ?? ''))} />
    {props.trailing ?? null}
  </View>
}

/** A TextField that shows a value to select and copy (a token shown once): read-only, at full strength rather than dimmed. */
export function ReadonlyTextField(props: { value: string; accessibilityLabel?: string; testID?: string; class?: string; trailing?: any }) {
  const field = FieldContext()
  return <View class={lookClass('flex-row items-center min-h-9 gap-2 rounded-control border border-input bg-muted px-2.5 focus-within:border-primary ' + (props.class ?? ''))}>
    <Input testID={props.testID} accessibilityLabel={props.accessibilityLabel ?? field?.label} accessibilityDescription={field?.note}
      accessibilityDescribedBy={field?.noteRef() ?? null} value={props.value} readonly onChange={() => undefined}
      class={lookClass("flex-1 min-h-8 font-mono text-small text-foreground-strong bg-transparent border-0")} />
    {props.trailing ?? null}
  </View>
}

/** The reference's USwitch: a track and thumb in the accent color when on. */
export function Switch(props: { checked: boolean; change: (checked: boolean) => void; label?: string; disabled?: boolean; testID?: string }) {
  const field = FieldContext()
  return <BaseSwitch testID={props.testID} checked={props.checked} disabled={props.disabled} accessibilityLabel={props.label ?? field?.label}
    accessibilityDescription={field?.note} accessibilityDescribedBy={field?.noteRef() ?? null} accessibilityState={{ invalid: !!field?.invalid }}
    onChange={event => props.change(event.checked)}
    trackClass={focusRing + ' w-9 h-5 rounded-full p-0.5 justify-center ' + (props.checked ? 'bg-primary' : 'bg-input')}
    thumbClass={lookClass('w-4 h-4 rounded-full bg-card shadow-sm ' + (props.checked ? 'self-end' : 'self-start'))} />
}

export function Checkbox(props: {
  checked: boolean; change: (checked: boolean) => void; label?: string; indeterminate?: boolean; disabled?: boolean; testID?: string
  /** The box inside a row that is the checkbox itself (role, name, Tab stop): it stays out of the accessibility tree and Tab. */
  decorative?: boolean
}) {
  return <BaseCheckbox testID={props.testID} checked={props.checked} indeterminate={props.indeterminate} disabled={props.disabled}
    accessibilityLabel={props.decorative ? undefined : props.label} onChange={event => props.change(event.checked)}
    focusable={props.decorative ? false : undefined} accessibilityElementsHidden={props.decorative}
    importantForAccessibility={props.decorative ? 'no-hide-descendants' : undefined}
    class={focusRing + ' w-4 h-4 rounded-[4px] border items-center justify-center ' + (props.checked || props.indeterminate ? 'bg-primary border-primary' : 'bg-card border-input')}
    indicatorClass={"w-2 h-2 rounded-[2px] bg-primary-foreground " + (props.checked || props.indeterminate ? "" : "opacity-0")} />
}

/** The reference's USelect over string values: a field-styled trigger showing the chosen label. */
export function Select(props: { value: string | null; change: (value: string) => void; items: { value: string; label: string; disabled?: boolean }[]; placeholder?: string; label?: string; disabled?: boolean; testID?: string; class?: string }) {
  const chosen = () => props.items.find(item => item.value === props.value)?.label
  const field = FieldContext()
  return <BaseSelect testID={props.testID} value={props.value} disabled={props.disabled} accessibilityLabel={props.label ?? field?.label}
    accessibilityDescription={field?.note} accessibilityDescribedBy={field?.noteRef() ?? null}
    accessibilityState={{ invalid: !!field?.invalid, disabled: !!props.disabled }}
    items={props.items.map(item => ({ value: item.value, title: item.label, disabled: item.disabled }))}
    onChange={event => { if (event.value !== null) props.change(event.value) }}
    popupClass={lookClass("bg-card rounded-control border border-border shadow-xl p-1")}
    itemClass={lookClass("min-h-8 px-2.5 rounded-[6px] justify-center text-small text-foreground-strong focus:bg-hover selected:bg-active selected:text-primary")}
    trigger={<View class={lookClass(focusRing + ' flex-row items-center gap-2 min-h-9 rounded-control border bg-card px-2.5 ' + (field?.invalid ? 'border-c-red ' : 'border-input ') + (props.disabled ? 'opacity-60 ' : 'hover:bg-hover ') + (props.class ?? ''))}>
      <Text class={'flex-1 truncate text-body ' + (chosen() ? 'text-foreground-strong' : 'text-muted-foreground')}>{chosen() ?? props.placeholder ?? 'Choose…'}</Text>
      <Icon src={icon.down} size={15} />
    </View>} />
}

/**
 * A button that opens a menu, the reference's UDropdownMenu: a popup at the trigger on desktops and
 * the web, a sheet on phones. Items report their `id`. `children` draws the trigger.
 */
/**
 * A menu its trigger opens: a popup below the trigger on the desktops and the web, a sheet that
 * slides up from the bottom on phones. `title` heads the sheet (default: `label`).
 */
export function Menu(props: { items: Omit<Action, 'confirm'>[]; select: (id: string) => void; label: string; title?: string; children?: any; testID?: string
  /** Shown while the pointer rests on a trigger that has no text of its own (an icon). */
  tooltip?: string }) {
  const sheet = signal(false)
  let ref: ViewRef | undefined
  // The popup gives the focus back to its trigger itself (WAI-ARIA's menu button); the phone's sheet does here.
  const trigger = (press?: () => void) => <View ref={r => ref = r} role="button" focusable testID={props.testID} accessibilityLabel={props.label} tooltip={tip(props.tooltip)}
    accessibilityState={{ hasPopup: true, expanded: isPhone() ? sheet() : undefined }} onPress={press}
    class={lookClass(focusRing + ' rounded-control')}>{props.children}</View>
  return <>{isPhone()
    ? <>
      {trigger(() => sheet.set(true))}
      <ActionSheet open={sheet()} close={() => { sheet.set(false); restoreFocus(ref) }} title={props.title ?? props.label} groups={[props.items]} select={props.select} testID={props.testID} />
    </>
    : <BaseMenu popupClass={lookClass(popupClass)} popupStartingClass={popupStartingClass} trigger={trigger()}>
      <PopupItems groups={[props.items]} select={props.select} testID={props.testID} />
    </BaseMenu>}</>
}
