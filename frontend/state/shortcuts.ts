// Keyboard shortcuts, one table as in the reference (app/composables/useHotkeys.ts). The help sheet
// (shell/ShortcutHelp.tsx) and the application menu (shell/AppMenu.tsx) list the table; the shell
// binds the handlers by id. data/keys.ts writes the keys as the platform does.
import { cleanup, effect, keymap, lifecycle, platform, signal } from 'nsh'
import type { KeyEvent } from 'nsh/types'
import { keyStyle } from '../data/keys'
import type { KeyStyle } from '../data/keys'

export type ShortcutGroup = 'Navigation' | 'Mail' | 'Calendar' | 'Search' | 'General'

type ShortcutInfo = {
  id: string
  /** Its keys on every platform, as nsh/keymap writes them; a space separates a sequence's steps (`g i`). */
  keys: readonly string[]
  /**
   * Its command key outside a browser, as the desktops' menus have them (⌘N, ⌘R, ⇧⌘J): bound there and
   * shown in the application menu. A browser keeps these keys (a new window, reloading), so the web
   * leaves them out. Apple's and the other platforms' keys when they differ.
   */
  command?: string | { readonly apple: string; readonly pc: string }
  label: string
  group: ShortcutGroup
  /** Documented here but bound elsewhere (the calendar's own keys, Back and Forward). */
  external?: boolean
  /** Only where the app runs outside a browser, which has its own Back and Forward. */
  nativeOnly?: boolean
  /** The character the shortcut is: typing it fires the shortcut on any keyboard layout (`typedShortcut`). */
  typed?: string
}

export const shortcuts = [
  { id: 'goMail', keys: [], command: 'mod+1', label: 'Go to Mail', group: 'Navigation' },
  { id: 'goInbox', keys: ['g i'], label: 'Go to Inbox', group: 'Navigation' },
  { id: 'goAll', keys: ['g a'], label: 'Go to All mail', group: 'Navigation' },
  { id: 'goCalendar', keys: ['g c'], command: 'mod+2', label: 'Go to Calendar', group: 'Navigation' },
  { id: 'goContacts', keys: ['g p'], command: 'mod+3', label: 'Go to Contacts', group: 'Navigation' },
  { id: 'goSettings', keys: ['g s'], command: 'mod+,', label: 'Go to Settings', group: 'Navigation' },
  { id: 'back', keys: ['mod+['], label: 'Go back', group: 'Navigation', external: true, nativeOnly: true },
  { id: 'forward', keys: ['mod+]'], label: 'Go forward', group: 'Navigation', external: true, nativeOnly: true },
  { id: 'nextPane', keys: ['f6'], label: 'Move to the next pane', group: 'Navigation', external: true },
  { id: 'previousPane', keys: ['shift+f6'], label: 'Move to the previous pane', group: 'Navigation', external: true },
  { id: 'toggleSidebar', keys: [], command: { apple: 'ctrl+cmd+s', pc: 'f9' }, label: 'Show or hide the folder list', group: 'Navigation' },
  { id: 'undoToast', keys: ['mod+z'], label: 'Undo the last action', group: 'General', external: true },
  { id: 'searchCategory', keys: ['ctrl+tab'], label: 'Next search category', group: 'Search', external: true },
  { id: 'searchCategoryBack', keys: ['ctrl+shift+tab'], label: 'Previous search category', group: 'Search', external: true },
  { id: 'newMessage', keys: [], command: 'mod+n', label: 'New message', group: 'Mail' },
  { id: 'reply', keys: [], command: 'mod+r', label: 'Reply', group: 'Mail' },
  { id: 'replyAll', keys: [], command: 'mod+shift+r', label: 'Reply all', group: 'Mail' },
  { id: 'forwardMessage', keys: [], command: 'mod+shift+f', label: 'Forward', group: 'Mail' },
  { id: 'next', keys: ['j', 'shift+down'], label: 'Next message', group: 'Mail' },
  { id: 'previous', keys: ['k', 'shift+up'], label: 'Previous message', group: 'Mail' },
  { id: 'close', keys: ['escape'], label: 'Close the open message', group: 'Mail' },
  { id: 'archive', keys: [], command: { apple: 'ctrl+cmd+a', pc: 'ctrl+shift+a' }, label: 'Archive', group: 'Mail' },
  { id: 'trash', keys: ['backspace', 'delete'], label: 'Move to Trash', group: 'Mail' },
  { id: 'junk', keys: ['shift+1'], command: 'mod+shift+j', label: 'Move to Junk', group: 'Mail', typed: '!' },
  { id: 'readState', keys: [], command: 'mod+shift+u', label: 'Mark as read or unread', group: 'Mail' },
  { id: 'flag', keys: [], command: 'mod+shift+l', label: 'Flag or unflag', group: 'Mail' },
  { id: 'calendarPrevious', keys: ['alt+left'], label: 'Previous calendar period', group: 'Calendar', external: true },
  { id: 'calendarNext', keys: ['alt+right'], label: 'Next calendar period', group: 'Calendar', external: true },
  { id: 'search', keys: ['/', 'mod+k'], label: 'Search your archive', group: 'Search', typed: '/' },
  { id: 'help', keys: ['shift+/'], command: 'mod+/', label: 'Show keyboard shortcuts', group: 'General', typed: '?' },
] as const satisfies readonly ShortcutInfo[]

export type ShortcutId = (typeof shortcuts)[number]['id']

export const shortcutGroups: readonly ShortcutGroup[] = ['Navigation', 'Mail', 'Calendar', 'Search', 'General']

const byId = (id: ShortcutId) => (shortcuts as readonly ShortcutInfo[]).find(item => item.id === id)!

/** Whether the app runs outside a browser, where the command keys and Back and Forward are its own. */
const native = () => platform.os !== 'web'

/**
 * The keys shortcut `id` has where the app runs: its keys, then its command key outside a browser.
 * None for a shortcut of the native apps in a browser.
 */
export function shortcutKeys(id: ShortcutId, style: KeyStyle = keyStyle()): string[] {
  const item = byId(id)
  if (item.nativeOnly && !native()) return []
  const command = native() && item.command ? [typeof item.command === 'string' ? item.command : item.command[style]] : []
  return [...item.keys, ...command]
}

/** A keystroke a menu can carry: with Command or Control, or a function key. Plain keys belong to text fields. */
const commandKey = (keys: string) => !keys.includes(' ') && (/(^|\+)(mod|cmd|ctrl)\+/.test(keys) || /^f\d+$/.test(keys))

/** The shortcut the application menu shows for `id`: its first key with Command or Control. */
export const menuShortcut = (id: ShortcutId, style: KeyStyle = keyStyle()) => shortcutKeys(id, style).find(commandKey)

/** The key a hint or tooltip shows for `id`: its first key where the app runs. */
export const hintKeys = (id: ShortcutId, style: KeyStyle = keyStyle()): string | undefined => shortcutKeys(id, style)[0]

/** How long the second key of a sequence (`g i`) may wait, as in the reference. */
const sequenceTimeout = 1000

/**
 * The shortcut whose `typed` character the key `e` types, on any layout. nsh's keymap matches a
 * key by where it sits on the US layout (on macOS by what the current layout types without
 * Shift), so `shift+/` misses a Danish `?` (Shift and the key right of 0) and `/` a Danish `/`
 * (Shift+7). Command or Control make a key a command, not a character (AltGr, which types with
 * Control, still counts); a held key's repeats do not count.
 */
export function typedShortcut(e: Pick<KeyEvent, 'key' | 'modifiers' | 'repeat'>): { id: ShortcutId; keys: string } | undefined {
  const m = e.modifiers
  if (e.repeat || m.platform || (m.control && !m.altGraph)) return undefined
  const shortcut = (shortcuts as readonly ShortcutInfo[]).find(item => item.typed === e.key)
  return shortcut && { id: shortcut.id as ShortcutId, keys: shortcut.keys[0]! }
}

/** Whether Shift is the one modifier held after the key transition `e` (a modifier key's own included). */
export const shiftAlone = (e: Pick<KeyEvent, 'modifiers'>) =>
  e.modifiers.shift && !e.modifiers.control && !e.modifiers.alt && !e.modifiers.platform

/**
 * The capture rule of the app's outermost view, which keeps macOS from beeping at a typed shortcut.
 * A key no binding takes goes on to AppKit, which beeps when no view takes it; a listener cannot
 * stop that (nsh never waits for JS), only a mounted `captureKeys` rule consumes a key first. A rule
 * names keys as the keymap does, so a Danish `?` (Shift and `+` to macOS) has no name, and only
 * `"all"` takes it. So on macOS the view takes every key while Shift alone is held and no view has
 * the keyboard focus, which is how `?` and `/` are typed there: bindings still come first, and
 * Command or another modifier ends it, so ⇧⌘ shortcuts reach the menus. Meanwhile a Shift key with
 * a native default does nothing (Shift+Tab from nowhere moves no focus). Other platforms do not beep
 * at a key nobody takes.
 */
export const typedCapture = (shift: boolean, focusInside: boolean, os: string = platform.os): 'all' | 'none' =>
  os === 'macos' && shift && !focusInside ? 'all' : 'none'

/** The props of the app's outermost view that run the `typed` shortcuts (`bindShortcuts`). */
export interface TypedKeys {
  onKeyDown: (e: KeyEvent) => void
  onKeyUp: (e: KeyEvent) => void
  onFocusIn: () => void
  onFocusOut: () => void
  /** Its `captureKeys` rule (`typedCapture`), read in the JSX so it follows the keys held. */
  capture: () => 'all' | 'none'
}

/**
 * Binds the shortcuts that have a handler while the calling component is mounted. Single keys go
 * to `keymap`; a sequence binds its second key for one second after the first. Plain keys do not
 * fire while a text field has the focus; `mod+k` does, and so do the command keys, as a menu's.
 * A handler hears the keystroke as the table writes it.
 *
 * Returns the props of the app's outermost view, where keys start while nothing has the focus: its
 * `onKeyDown` runs a `typed` shortcut by the character typed (`typedShortcut`), and its capture
 * rule keeps macOS from beeping at it (`typedCapture`). A key a binding took never reaches the
 * listener, and text fields and web views keep their keys, so it acts only where the keymap missed
 * the key and nobody is typing.
 */
export function bindShortcuts(handlers: Partial<Record<ShortcutId, (keys: string) => void>>): TypedKeys {
  const sequences = new Map<string, Record<string, () => void>>()
  for (const shortcut of shortcuts as readonly ShortcutInfo[]) {
    const handler = handlers[shortcut.id as ShortcutId]
    if (!handler || shortcut.external) continue
    for (const keys of shortcutKeys(shortcut.id as ShortcutId)) {
      const [first, second] = keys.split(' ')
      if (second) sequences.set(first!, { ...sequences.get(first!), [second]: () => handler(keys) })
      // Escape goes on to an open dialog or menu as well, which closes itself; the handler stands aside then.
      else keymap.bind(keys, () => handler(keys), {
        when: keys === 'mod+k' ? 'always' : commandKey(keys) ? undefined : 'notEditing',
        passThrough: keys === 'escape',
      })
    }
  }
  for (const [first, seconds] of sequences) {
    let release: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const end = () => {
      release?.()
      release = undefined
      clearTimeout(timer)
    }
    cleanup(end)
    keymap.bind(first, () => {
      end()
      release = keymap.bind(
        Object.fromEntries(Object.entries(seconds).map(([key, run]) => [key, () => { end(); run() }])),
        { when: 'notEditing' },
      )
      timer = setTimeout(end, sequenceTimeout)
    }, { when: 'notEditing' })
  }
  const shift = signal(false)
  const focusInside = signal(false)
  // The app in the background hears no release of a key held as it left.
  effect(() => { if (lifecycle() !== 'active') shift.set(false) })
  return {
    onKeyDown: e => {
      shift.set(shiftAlone(e))
      const shortcut = typedShortcut(e)
      if (shortcut) handlers[shortcut.id]?.(shortcut.keys)
    },
    onKeyUp: e => shift.set(shiftAlone(e)),
    onFocusIn: () => focusInside.set(true),
    onFocusOut: () => focusInside.set(false),
    capture: () => typedCapture(shift(), focusInside()),
  }
}
