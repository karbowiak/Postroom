// Keyboard shortcuts, one table as in the reference (app/composables/useHotkeys.ts). The help sheet
// (shell/ShortcutHelp.tsx) lists the table; the shell binds the handlers by id.
import { cleanup, keymap } from 'nsh'
import type { KeyEvent } from 'nsh/types'

export type ShortcutGroup = 'Navigation' | 'Mail' | 'Calendar' | 'Search' | 'General'

type ShortcutInfo = {
  id: string
  keys: readonly string[]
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
  { id: 'goInbox', keys: ['g i'], label: 'Go to Inbox', group: 'Navigation' },
  { id: 'goAll', keys: ['g a'], label: 'Go to All mail', group: 'Navigation' },
  { id: 'goCalendar', keys: ['g c'], label: 'Go to Calendar', group: 'Navigation' },
  { id: 'goContacts', keys: ['g p'], label: 'Go to Contacts', group: 'Navigation' },
  { id: 'goSettings', keys: ['g s'], label: 'Go to Settings', group: 'Navigation' },
  { id: 'back', keys: ['mod+['], label: 'Go back', group: 'Navigation', external: true, nativeOnly: true },
  { id: 'forward', keys: ['mod+]'], label: 'Go forward', group: 'Navigation', external: true, nativeOnly: true },
  { id: 'nextPane', keys: ['f6'], label: 'Move to the next pane', group: 'Navigation', external: true },
  { id: 'previousPane', keys: ['shift+f6'], label: 'Move to the previous pane', group: 'Navigation', external: true },
  { id: 'undoToast', keys: ['mod+z'], label: 'Undo the last action', group: 'General', external: true },
  { id: 'searchCategory', keys: ['ctrl+tab'], label: 'Next search category', group: 'Search', external: true },
  { id: 'searchCategoryBack', keys: ['ctrl+shift+tab'], label: 'Previous search category', group: 'Search', external: true },
  { id: 'next', keys: ['j', 'shift+down'], label: 'Next message', group: 'Mail' },
  { id: 'previous', keys: ['k', 'shift+up'], label: 'Previous message', group: 'Mail' },
  { id: 'close', keys: ['escape'], label: 'Close the open message', group: 'Mail' },
  { id: 'trash', keys: ['delete', 'backspace'], label: 'Move to Trash', group: 'Mail' },
  { id: 'junk', keys: ['shift+1'], label: 'Move to Junk', group: 'Mail', typed: '!' },
  { id: 'calendarPrevious', keys: ['alt+left'], label: 'Previous calendar period', group: 'Calendar', external: true },
  { id: 'calendarNext', keys: ['alt+right'], label: 'Next calendar period', group: 'Calendar', external: true },
  { id: 'search', keys: ['/', 'mod+k'], label: 'Search your archive', group: 'Search', typed: '/' },
  { id: 'help', keys: ['shift+/'], label: 'Show keyboard shortcuts', group: 'General', typed: '?' },
] as const satisfies readonly ShortcutInfo[]

export type ShortcutId = (typeof shortcuts)[number]['id']

export const shortcutGroups: readonly ShortcutGroup[] = ['Navigation', 'Mail', 'Calendar', 'Search', 'General']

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

/**
 * Binds the shortcuts that have a handler while the calling component is mounted. Single keys go
 * to `keymap`; a sequence binds its second key for one second after the first. Shortcuts do not
 * fire while a text field has the focus, except `mod+k`. A handler hears the keystroke as the
 * table writes it.
 *
 * Returns the `onKeyDown` listener for the app's outermost view, where keys start while nothing
 * has the focus: it runs a `typed` shortcut by the character typed (`typedShortcut`). A key a
 * binding took never reaches it, and text fields and web views keep their keys, so it acts only
 * where the keymap missed the key and nobody is typing.
 */
export function bindShortcuts(handlers: Partial<Record<ShortcutId, (keys: string) => void>>): (e: KeyEvent) => void {
  const sequences = new Map<string, Record<string, () => void>>()
  for (const shortcut of shortcuts as readonly ShortcutInfo[]) {
    const handler = handlers[shortcut.id as ShortcutId]
    if (!handler || shortcut.external) continue
    for (const keys of shortcut.keys) {
      const [first, second] = keys.split(' ')
      if (second) sequences.set(first!, { ...sequences.get(first!), [second]: () => handler(keys) })
      // Escape goes on to an open dialog or menu as well, which closes itself; the handler stands aside then.
      else keymap.bind(keys, () => handler(keys), { when: keys === 'mod+k' ? 'always' : 'notEditing', passThrough: keys === 'escape' })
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
  return e => {
    const shortcut = typedShortcut(e)
    if (shortcut) handlers[shortcut.id]?.(shortcut.keys)
  }
}

/** A shortcut as the platform writes it, for hints: `⌘K` on Apple platforms, `Ctrl+K` elsewhere. */
export const shortcutLabel = (keys: string) => keymap.label(keys)

const keyNames: Record<string, string> = {
  escape: 'Esc', up: '↑', down: '↓', left: '←', right: '→', delete: 'Delete', backspace: 'Backspace',
  shift: 'Shift', alt: 'Alt', ctrl: 'Ctrl', '/': '/',
}
/** The keys a shortcut's help row shows, one string per key cap: `shift+/` is `?`, `shift+1` is `!`. */
export function shortcutCaps(step: string): string[] {
  if (step === 'shift+/') return ['?']
  if (step === 'shift+1') return ['!']
  if (step.startsWith('mod+')) return [shortcutLabel(step)]
  return step.split('+').map(part => keyNames[part] ?? part.toUpperCase())
}
