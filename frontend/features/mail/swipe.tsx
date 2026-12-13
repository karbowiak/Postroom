// A phone's swipe on a mail row, the reference's native app swipe (useNativeMailSwipe) with
// MailRowActions' look: the row slides with the finger and shows what letting go does behind it.
// Left archives, or past the second stop deletes; right marks read (or unread), or past the
// second stop moves to Junk, each step with a haptic tick. A shorter swipe snaps back. The drawer
// keeps the screen's left edge (it claims those touches first), and a vertical drag stays the list's.
import { batch, cleanup, computed, effect, reduceMotion, signal, untracked, View } from 'nsh'
import { Text } from '../../ui/text'
import type { GestureResponderEvent, ResponderGestureState } from 'nsh'
import { Haptics, isAvailable as hasHaptics } from 'nsh/mobile'
import { Icon } from '../../ui/primitives'
import { color, isPhone, tokenColor } from '../../ui/theme'
import { mailActionLooks } from './actionLooks'
import { motionReduced } from '../../ui/look'

export type RowSwipeAction = 'archive' | 'trash' | 'read' | 'unread' | 'junk'

/** Swipe travel that arms the first action of a side, and the longer travel that arms the second. */
export const firstStop = 72
export const secondStop = 152
/** Travel before the row claims the gesture from the list. */
const claimDistance = 10
/** The reference's `--duration-base` and `--ease-out`. */
/** No sliding or springing back: the system's or the account's Reduce motion. */
const stillness = () => reduceMotion() || motionReduced()
const motion = { transitionProperty: 'transform', transitionDuration: 200 as number, transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)' } as const
/** How long a committed row stays slid away for the list to drop it before it comes back. */
const holdAfterCommit = 900

/** The action a swipe of `offset` points (negative: left) performs on release, if any. */
export function rowSwipeAction(offset: number, unread = true): RowSwipeAction | undefined {
  const distance = Math.abs(offset)
  if (distance < firstStop) return undefined
  if (offset < 0) return distance >= secondStop ? 'trash' : 'archive'
  return distance >= secondStop ? 'junk' : unread ? 'read' : 'unread'
}

const looks: Record<RowSwipeAction, { label: string; icon: typeof mailActionLooks.archive.icon; fill: string }> = {
  archive: { label: mailActionLooks.archive.label, icon: mailActionLooks.archive.icon, fill: 'bg-primary' },
  trash: { label: mailActionLooks.trash.label, icon: mailActionLooks.trash.icon, fill: 'bg-c-red' },
  read: { label: mailActionLooks.read.label, icon: mailActionLooks.read.icon, fill: 'bg-c-blue' },
  unread: { label: mailActionLooks.unread.label, icon: mailActionLooks.unread.icon, fill: 'bg-c-blue' },
  junk: { label: mailActionLooks.junk.label, icon: mailActionLooks.junk.icon, fill: 'bg-c-orange' },
}

const tick = () => { if (hasHaptics) Haptics.impact('light') }

/**
 * The swipe's actions as a screen reader offers them (VoiceOver's Actions rotor, TalkBack's actions
 * menu), since it cannot swipe: Archive, Delete, Mark as read or unread, Move to Junk. Rows pass these
 * to `accessibilityActions` and run `swipeActionNamed` of the chosen one through the same `act`.
 */
export function swipeAccessibilityActions(unread: boolean, inJunk = false): { name: RowSwipeAction; label: string }[] {
  return [
    { name: 'archive', label: 'Archive' },
    { name: 'trash', label: 'Delete' },
    unread ? { name: 'read', label: 'Mark as read' } : { name: 'unread', label: 'Mark as unread' },
    ...(inJunk ? [] : [{ name: 'junk' as const, label: 'Move to Junk' }]),
  ]
}

/** The swipe action an accessibility action names, if it is one. */
export function swipeActionNamed(name: string): RowSwipeAction | undefined {
  return (['archive', 'trash', 'read', 'unread', 'junk'] as const).find(action => action === name)
}

/** True when a drag has gone far enough sideways, and mostly sideways, for the row to take it. */
export function claimsSwipe(dx: number, dy: number) {
  return Math.abs(dx) > claimDistance && Math.abs(dx) >= Math.abs(dy)
}

/** Travel after which a touch is a drag, not a press. */
const touchSlop = 8
/** How long after the finger lifts the touch still decides: the press arrives with the release. */
const touchLinger = 400

/**
 * One touch on a swipeable row, for the row's press and long press. The row slides with the finger,
 * so the finger never leaves it and Android still delivers the press under a swipe: a long press
 * once a slow swipe passes half a second, a tap at the release. `press` and `longPress` wrap the
 * row's handlers to drop those, and a long press that came first keeps the swipe out of that touch.
 * Presses without a touch (a screen reader's, the keyboard's) always pass.
 */
export function rowTouch(now = () => Date.now()) {
  let from = { x: 0, y: 0 }
  let moved = false
  let held = false
  let down = false
  let lifted = -Infinity
  const touching = () => down || now() - lifted < touchLinger
  return {
    start(event: GestureResponderEvent) { from = { x: event.pageX, y: event.pageY }; moved = false; held = false; down = true },
    move(event: GestureResponderEvent) {
      if (Math.abs(event.pageX - from.x) > touchSlop || Math.abs(event.pageY - from.y) > touchSlop) moved = true
    },
    end() { if (down) { down = false; lifted = now() } },
    /** The swipe took the touch. */
    swiped() { moved = true },
    /** A long press already answered this touch. */
    held: () => touching() && held,
    press<E>(run: (event: E) => void) {
      return (event: E) => { if (!touching() || (!moved && !held)) run(event) }
    },
    longPress<E>(run: (event: E) => void) {
      return (event: E) => {
        if (touching() && moved) return
        held = true
        run(event)
      }
    },
  }
}
export type RowTouch = ReturnType<typeof rowTouch>

/**
 * Makes `children` swipeable on phones. `id` is the row's message; the list recycles rows, so a new
 * message puts the row back in place at once. `act` runs the action a released swipe arms. `class`
 * shapes the clip (its corners and margins); `surface` is the background the row slides on, so the
 * action behind it does not show through.
 */
export function SwipeRow(props: {
  id: () => number
  /** Unique key when a synthetic numeric id may repeat across groups (e.g. day bundles). */
  rowKey?: () => string | number
  /** Whether the message is unread: a right swipe marks it read, else unread. */
  unread?: () => boolean
  /** A bundle's swipe: left only, one action labelled `archiveLabel` that opens its review (it never files mail itself). */
  archiveLabel?: () => string
  act: (action: RowSwipeAction, id: number) => void
  /** The touch the row's press and long press check (`rowTouch`). */
  touch?: RowTouch
  class?: string
  surface?: string
  children?: any
}) {
  const key = () => props.rowKey?.() ?? props.id()
  const offset = signal(0)
  /** True while the row settles (snaps back or slides away): only then does it animate. */
  const settling = signal(false)
  /** What letting go does: set while dragging, kept while a committed row slides away. */
  const action = signal<RowSwipeAction | undefined>(undefined)
  /** The action shows behind the row while it is off its place or settling back. */
  const open = computed(() => offset() !== 0 || settling())
  let start = 0
  let width = 400
  let timer: ReturnType<typeof setTimeout> | undefined

  const stopTimer = () => { clearTimeout(timer); timer = undefined }
  cleanup(stopTimer)
  /** Puts the row in place at once. */
  const reset = () => batch(() => { stopTimer(); settling.set(false); offset.set(0); action.set(undefined) })
  // A recycled row showing another message starts in place, without sliding back.
  effect(() => { key(); untracked(reset) })
  effect(() => { if (!isPhone()) untracked(reset) })
  /** Animates the row to `x`. */
  const settle = (x: number) => {
    stopTimer()
    batch(() => { settling.set(true); offset.set(x) })
    if (x === 0) timer = setTimeout(reset, motion.transitionDuration + 20)
  }

  function claim(event: GestureResponderEvent, gesture: ResponderGestureState) {
    if (!isPhone() || props.touch?.held() || !claimsSwipe(gesture.dx, gesture.dy)) return false
    start = event.pageX - gesture.dx
    return true
  }
  function grant(event: GestureResponderEvent) {
    props.touch?.swiped()
    stopTimer()
    settling.set(false)
    move(event)
  }
  function move(event: GestureResponderEvent) {
    const x = props.archiveLabel ? Math.min(0, event.pageX - start) : event.pageX - start
    const next = props.archiveLabel ? (-x >= firstStop ? 'archive' : undefined) : rowSwipeAction(x, props.unread?.() ?? true)
    if (next !== action()) tick()
    batch(() => { offset.set(x); action.set(next) })
  }
  function release() {
    const armed = action()
    const id = props.id()
    if (!armed) return settle(0)
    // Read state keeps the row: it slides back. Filing slides it out of the way; the list drops it once
    // the action lands, else it comes back.
    if (armed === 'read' || armed === 'unread' || props.archiveLabel) { settle(0); props.act(armed, id); return }
    settle(offset() < 0 ? -width : width)
    props.act(armed, id)
    timer = setTimeout(() => { if (props.id() === id) { action.set(undefined); settle(0) } }, holdAfterCommit)
  }

  return <View class={'relative overflow-hidden ' + (props.class ?? '')}
    onLayout={event => { width = event.bounds.size.width || width }}
    panActivation={isPhone() ? { activeOffsetX: claimDistance, failOffsetY: claimDistance } : undefined}
    onTouchStart={event => { start = event.pageX; props.touch?.start(event) }}
    onTouchMove={props.touch?.move} onTouchEnd={props.touch?.end} onTouchCancel={props.touch?.end}
    onMoveShouldSetResponder={claim}
    onResponderGrant={grant}
    onResponderMove={move}
    onResponderRelease={release}
    onResponderTerminate={() => settle(0)}
    onResponderTerminationRequest={() => false}>
    {open() ? <SwipeActions action={action} rowKey={key} unread={props.unread} right={() => offset() > 0} label={props.archiveLabel} /> : null}
    <View testID={'swipe-' + key()} class={open() ? props.surface ?? 'bg-card' : ''}
      style={{ transform: [{ translateX: offset() }], ...(settling() && !stillness() ? motion : {}) }}>
      {props.children}
    </View>
  </View>
}

/** What letting go of a swipe does, drawn behind the sliding row on the side it opens (MailRowActions). */
export function SwipeActions(props: { action: () => RowSwipeAction | undefined; rowKey: () => string | number; unread?: () => boolean; right?: () => boolean; label?: () => string }) {
  const right = () => !!props.right?.()
  /** Before the first stop the side's first action shows, unarmed, on grey. */
  const shown = (): RowSwipeAction => props.action() ?? (right() ? ((props.unread?.() ?? true) ? 'read' : 'unread') : 'archive')
  const armed = () => props.action() !== undefined
  const look = () => looks[shown()]
  const ink = () => !armed() ? color.muted : tokenColor('primary-foreground')
  const transition = () => stillness() ? {} : { transitionProperty: 'colors', transitionDuration: 120 }
  return <View testID={'swipe-actions-' + props.rowKey()} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    class={'absolute inset-0 flex-row items-center ' + (right() ? 'justify-start pl-5 ' : 'justify-end pr-5 ') + (armed() ? look().fill : 'bg-muted')}
    style={{ pointerEvents: 'none', ...transition() }}>
    <View class="items-center gap-1">
      <View style={{ transform: [{ scale: armed() ? 1.15 : 1 }], ...(stillness() ? {} : { transitionProperty: 'transform', transitionDuration: 120 }) }}>
        <Icon src={look().icon} size={22} color={ink()} />
      </View>
      <Text class="text-meta font-semibold" style={{ color: ink() }}>{props.label?.() ?? look().label}</Text>
    </View>
  </View>
}
