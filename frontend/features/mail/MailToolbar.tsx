import { computed, signal, View } from 'nsh'
import { Text } from '../../ui/text'
import type { ImageAsset, ViewRef } from 'nsh/types'
import { useReaderSteps } from '../../state/mailNav'
import { isStarred, isUnread } from '../../data/mail'
import type { MailMessage } from '../../data/mail'
import { useWorkspace } from '../../state/workspace'
import { icon } from '../../ui/icons'
import { Menu, noteTrigger } from '../../ui/controls'
import { Icon, NavButton, Spacer } from '../../ui/primitives'
import { isPhone, tokenColor, focusRing } from '../../ui/theme'
import { mailActionLooks } from './actionLooks'
import { useComposer } from '../../state/composer'
import { InspectorModal } from './Inspector'
import { MovePicker } from './MovePicker'
import { lookClass, textSize } from '../../ui/look'
import { tip } from '../../ui/tooltip'
import { hintKeys } from '../../state/shortcuts'

/** An icon action tinted with its tone, as the reference's `.mail-action[data-tone]`. */
function Action(props: {
  label: string; icon: ImageAsset; tone: string; press: () => void; showLabel?: boolean; primary?: boolean; testID?: string
  /** A toggle (Flag): whether it is on, as a screen reader says it ("Flag, toggle button, pressed"). */
  pressed?: boolean
  /** The pointer's hint, when it says more than the label ("Remove flag"). */
  hint?: string
  /** Its shortcut, which the pointer's hint shows. */
  keys?: string
  ref?: (ref: ViewRef) => void
}) {
  let ref: ViewRef | undefined
  // The pointer's label for an icon-only action, a hint that says more than the visible label, or the shortcut.
  const tooltip = () => props.showLabel && !props.hint && !props.keys ? undefined : props.hint ?? props.label
  return <View ref={r => { ref = r; props.ref?.(r) }} role="button" focusable testID={props.testID} accessibilityLabel={props.label} tooltip={tip(tooltip(), undefined, props.keys)}
    onPress={() => { noteTrigger(ref); props.press() }}
    accessibilityState={props.pressed === undefined ? undefined : { pressed: props.pressed }}
    class={lookClass(focusRing + ' ' + ('flex-row items-center gap-1.5 min-h-9 rounded-control px-2 '
      + (props.primary ? 'bg-primary/12 hover:bg-primary/20 ' : 'hover:bg-hover ') + (props.showLabel ? 'pr-3' : 'w-9 justify-center')))}>
    <Icon src={props.icon} size={18} color={tokenColor(props.tone)} />
    {props.showLabel ? <Text class={'text-body font-medium ' + (props.primary ? 'text-primary' : 'text-foreground-strong')}>{props.label}</Text> : null}
  </View>
}

function Divider() {
  return <View class="w-px h-6 bg-border mx-1.5" />
}

/** A menu trigger styled as an Action. */
function MenuAction(props: { label: string; icon: ImageAsset; tone: string; items: { id: string; label: string; checked?: boolean; icon?: ImageAsset; tone?: string }[]; select: (id: string) => void; testID?: string; showLabel?: string }) {
  return <Menu label={props.label} tooltip={props.showLabel ? undefined : props.label} items={props.items} select={props.select} testID={props.testID}>
    <View class={lookClass('min-h-9 flex-row items-center gap-1.5 rounded-control hover:bg-hover ' + (props.showLabel ? 'px-2 pr-3' : 'w-9 justify-center'))}>
      <Icon src={props.icon} size={18} color={tokenColor(props.tone)} />
      {props.showLabel ? <Text class="text-body font-medium text-foreground-strong">{props.showLabel}</Text> : null}
    </View>
  </Menu>
}

/** One toolbar action: a button, or (Tags) a menu of its own. */
type ToolbarItem = {
  id: string; label: string; icon: ImageAsset; tone: string; testID?: string
  /** The reply and filing actions carry a label when there is room. */
  labeled?: boolean
  press?: () => void; pressed?: boolean; hint?: string; keys?: string
  menu?: { id: string; label: string; checked?: boolean }[]; select?: (id: string) => void
}

/** Which actions stay in the toolbar first as room runs out; the rest move into More actions. */
const keepOrder = ['reply', 'archive', 'trash', 'junk', 'tags', 'read-state', 'flag', 'move', 'reply-all', 'forward', 'suggest', 'source']
/** An icon-only action, More actions, and a divider, in points. */
const ICON = 36
const DIVIDER = 13

/**
 * The reader toolbar, the reference's MailActions: reply group, filing and read state, tags, flag
 * and AI, then message navigation. It shows as much as fits the reader: labels go one action at a
 * time as it narrows, then actions move under More actions one at a time (keepOrder says which go
 * last). Label widths are estimated at the current type size; an icon-only action names itself in a
 * tooltip.
 */
export function MailToolbar(props: { message: MailMessage | undefined }) {
  const { mail, paneFocus } = useWorkspace()
  const composer = useComposer()
  const steps = useReaderSteps()
  const message = () => props.message
  const placement = () => mail.activePlacement()
  const hasMessage = computed(() => !!props.message)
  const inspecting = signal<number | null>(null)
  const moving = signal(false)
  const width = signal(0)
  // F6 lands on Reply in the message's pane.
  let reply: ViewRef | undefined
  paneFocus.paneStop('reader', () => message() ? reply : undefined)
  const role = computed(() => mail.folders.data()?.find(f => f.accountId === placement()?.accountId && f.path === placement()?.folder)?.role)
  const tagItems = () => (mail.tags.data() ?? []).map(t => ({
    id: String(t.id), label: t.name, checked: !!message()?.tags.some(applied => applied.id === t.id && applied.state === 'accepted'),
  }))
  const unread = () => placement() ? isUnread(placement()!) : false
  const starred = () => placement() ? isStarred(placement()!) : false
  const draftTarget = () => placement() ? { placementId: placement()!.placementId, accountId: placement()!.accountId } : undefined
  const looks = mailActionLooks
  /** The actions in toolbar order: replies, filing and read state, then tags, flag, AI and the source. */
  const items = (): ToolbarItem[][] => [
    [
      { id: 'reply', ...looks.reply, labeled: true, testID: 'action-reply', keys: hintKeys('reply'), press: () => composer.open('reply', draftTarget()) },
      { id: 'reply-all', ...looks.replyAll, labeled: true, testID: 'action-reply-all', keys: hintKeys('replyAll'), press: () => composer.open('reply-all', draftTarget()) },
      { id: 'forward', ...looks.forward, labeled: true, testID: 'action-forward', keys: hintKeys('forwardMessage'), press: () => composer.open('forward', draftTarget()) },
    ],
    [
      { id: 'archive', ...looks.archive, labeled: true, testID: 'action-archive', keys: hintKeys('archive'), press: () => void mail.act('archive') },
      { id: 'trash', ...looks.trash, label: 'Trash', labeled: true, testID: 'action-trash', keys: hintKeys('trash'), press: () => void mail.act('trash') },
      role() === 'junk'
        ? { id: 'junk', ...looks.notJunk, labeled: true, keys: hintKeys('junk'), press: () => void mail.act('not-junk') }
        : { id: 'junk', ...looks.junk, labeled: true, testID: 'action-junk', keys: hintKeys('junk'), press: () => void mail.act('junk') },
      { id: 'move', ...looks.move, label: 'Move to folder', labeled: true, testID: 'action-move', press: () => moving.set(true) },
      { id: 'read-state', ...(unread() ? looks.read : looks.unread), tone: looks.read.tone, label: unread() ? 'Mark read' : 'Mark unread', labeled: true, testID: 'action-read-state',
        keys: hintKeys('readState'), press: () => void mail.act(unread() ? 'read' : 'unread') },
    ],
    [
      { id: 'tags', ...looks.tag, testID: 'action-tags', menu: tagItems(),
        select: id => void mail.tag(Number(id), tagItems().find(t => t.id === id)?.checked ? 'remove' : 'apply') },
      { id: 'flag', ...(starred() ? looks.unflag : looks.flag), tone: looks.flag.tone, label: looks.flag.label, hint: starred() ? looks.unflag.label : looks.flag.label,
        pressed: starred(), testID: 'action-flag', keys: hintKeys('flag'), press: () => void mail.act(starred() ? 'unflag' : 'flag') },
      { id: 'suggest', ...looks.suggest, testID: 'action-suggest-tags', press: () => void mail.suggestTags() },
      { id: 'source', ...looks.source, testID: 'action-inspect', press: () => inspecting.set(message()!.id) },
    ],
  ]
  /** The room for actions: the toolbar less its padding and, beside a list, Previous, Next and Close. */
  const room = () => width() - 24 - (isPhone() ? 0 : 3 * ICON + DIVIDER)
  const count = () => items().flat().length
  /**
   * A labelled action's width: icon, gap and padding, and its label at the body size. The 0.6em per
   * character runs a little wide for the interface fonts, so the toolbar folds early rather than spills.
   */
  const labelWidth = (label: string) => Math.ceil(label.length * textSize('body') * 0.6) + 18 + 6 + 8 + 12
  /**
   * What fits: every action as an icon, then labels added in keepOrder while they fit (so a
   * narrowing reader drops them one at a time from the least used), and once even the icons do not
   * fit, the actions that do under More actions (`shown`; null shows them all).
   */
  const fit = computed(() => {
    const all = items().flat()
    // A phone keeps Reply, Archive, Trash and Junk; the rest are under More actions.
    if (isPhone()) return { labeled: new Set<string>(), shown: new Set(keepOrder.slice(0, 4)) }
    let used = all.length * ICON + 2 * DIVIDER
    if (!width()) return { labeled: new Set<string>(), shown: null }
    if (used > room()) {
      return { labeled: new Set<string>(), shown: new Set(keepOrder.slice(0, Math.max(1, Math.floor((room() - ICON - DIVIDER) / ICON)))) }
    }
    const labeled = new Set<string>()
    for (const id of keepOrder) {
      const item = all.find(candidate => candidate.id === id)
      if (!item?.labeled) continue
      const extra = labelWidth(item.label) - ICON
      if (used + extra > room()) break
      used += extra
      labeled.add(id)
    }
    return { labeled, shown: null }
  })
  const visible = (item: ToolbarItem) => fit().shown?.has(item.id) ?? true
  /**
   * The ids each group shows, and those under More actions. Memos that change only with the fit,
   * so a flag or read-state change updates its button in place rather than rebuilding the group
   * (and taking the keyboard focus from the button just pressed).
   */
  const sameIds = (a: string[][], b: string[][]) => JSON.stringify(a) === JSON.stringify(b)
  const groups = computed(() => items().map(group => group.filter(visible).map(item => item.id)), { equals: sameIds })
  const overflowIds = computed(() => [items().flat().filter(item => !visible(item) && !item.menu).map(item => item.id)], { equals: sameIds })
  const byId = (id: string) => items().flat().find(item => item.id === id)!
  const label = (item: ToolbarItem) => fit().labeled.has(item.id)
  const render = (id: string) => {
    const item = () => byId(id)
    return item().menu
      ? <MenuAction label={item().label} icon={item().icon} tone={item().tone} items={item().menu!} select={choice => item().select!(choice)} testID={item().testID} />
      : <Action ref={id === 'reply' ? r => reply = r : undefined} label={item().label} icon={item().icon} tone={item().tone} primary={id === 'reply'}
        showLabel={label(item())} pressed={item().pressed} hint={item().hint} keys={item().keys} press={() => item().press!()} testID={item().testID} />
  }
  return <View testID="mail-toolbar" role="toolbar" accessibilityLabel="Message actions" class="flex-row items-center min-h-14 px-3 border-b border-border" onLayout={event => width.set(event.bounds.size.width)}>
    {hasMessage() ? <>
      {groups()[0]!.map(render)}
      {groups()[0]!.length && groups()[1]!.length ? <Divider /> : null}
      {groups()[1]!.map(render)}
      <Spacer />
      {groups()[2]!.map(render)}
      {overflowIds()[0]!.length ? <MenuAction label="More actions" icon={icon.ellipsis} tone="muted-foreground" testID="action-more"
        items={overflowIds()[0]!.map(id => byId(id)).map(item => ({ id: item.id, label: item.id === 'move' ? 'Move to folder…' : item.hint ?? item.label, icon: item.icon, tone: item.tone }))}
        select={id => byId(id).press?.()} /> : null}
      {isPhone() ? null : <Divider />}
    </> : <Spacer />}
    {/* On a phone the top bar has Back, Previous and Next. */}
    {isPhone() ? null : <>
      <StepButton label="Previous message" icon={icon.up} enabled={steps.canStep(-1)} press={() => steps.step(-1)} testID="action-previous" keys={hintKeys('previous')} />
      <StepButton label="Next message" icon={icon.down} enabled={steps.canStep(1)} press={() => steps.step(1)} testID="action-next" keys={hintKeys('next')} />
      <NavButton label="Close message" icon={icon.close} iconOnly press={mail.close} keys={hintKeys('close')} />
    </>}
    <InspectorModal id={inspecting()} close={() => inspecting.set(null)} />
    <MovePicker open={moving()} close={() => moving.set(false)} ids={placement() ? [placement()!.placementId] : []}
      from={placement() ? { mailAccountId: placement()!.accountId, folder: placement()!.folder } : undefined} />
  </View>
}

/** Previous or Next: dimmed and inert at the list's end. */
function StepButton(props: { label: string; icon: ImageAsset; enabled: boolean; press: () => void; testID: string; keys?: string }) {
  return <View role="button" focusable={props.enabled} disabled={!props.enabled} testID={props.testID} accessibilityLabel={props.label} tooltip={tip(props.label, undefined, props.keys)}
    accessibilityState={{ disabled: !props.enabled }} onPress={() => { if (props.enabled) props.press() }}
    class={lookClass(focusRing + ' ' + ('h-9 w-9 items-center justify-center rounded-control hover:bg-hover ' + (props.enabled ? '' : 'opacity-40')))}>
    <Icon src={props.icon} />
  </View>
}
