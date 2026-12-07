import { onBeforeUnmount, onMounted } from 'vue'

export type ShortcutGroup = 'Navigation' | 'Mail' | 'Calendar' | 'Search' | 'General'

/** Documentation for one shortcut. Keys are space separated steps, each `mod+shift+key`. */
export type ShortcutInfo = {
  id: string
  keys: string
  description: string
  group: ShortcutGroup
  /** Documented here but handled elsewhere (for example the spotlight owns Cmd/Ctrl+K). */
  external?: boolean
}

export type Hotkey = {
  keys: string | string[]
  description: string
  group: ShortcutGroup
  handler: (event: KeyboardEvent) => void
  /** Skip the shortcut (and let the key through) while this returns false. */
  when?: () => boolean
  /** Still fire while a dialog is open. Typing in a field always wins. */
  allowInDialog?: boolean
}

/** Single source of truth: the help dialog renders this list and the page binds handlers by id. */
export const shortcuts = [
  { id: 'inbox', keys: 'g i', description: 'Go to Inbox', group: 'Navigation' },
  { id: 'all-mail', keys: 'g a', description: 'Go to All mail', group: 'Navigation' },
  { id: 'calendar', keys: 'g c', description: 'Go to Calendar', group: 'Navigation' },
  { id: 'contacts', keys: 'g p', description: 'Go to Contacts', group: 'Navigation' },
  { id: 'settings', keys: 'g s', description: 'Go to Settings', group: 'Navigation' },
  { id: 'next-message', keys: 'j', description: 'Next message', group: 'Mail' },
  { id: 'next-message-arrow', keys: 'shift+ArrowDown', description: 'Next message', group: 'Mail' },
  { id: 'previous-message', keys: 'k', description: 'Previous message', group: 'Mail' },
  { id: 'previous-message-arrow', keys: 'shift+ArrowUp', description: 'Previous message', group: 'Mail' },
  { id: 'close-message', keys: 'Escape', description: 'Close the open message', group: 'Mail' },
  { id: 'trash', keys: 'Delete', description: 'Move to Trash', group: 'Mail' },
  { id: 'trash-backspace', keys: 'Backspace', description: 'Move to Trash', group: 'Mail' },
  { id: 'junk', keys: '!', description: 'Move to Junk', group: 'Mail' },
  { id: 'search', keys: '/', description: 'Search your archive', group: 'Search' },
  { id: 'search-mod', keys: 'mod+k', description: 'Search your archive', group: 'Search', external: true },
  {
    id: 'calendar-previous',
    keys: 'alt+ArrowLeft',
    description: 'Previous calendar period',
    group: 'Calendar',
  },
  { id: 'calendar-next', keys: 'alt+ArrowRight', description: 'Next calendar period', group: 'Calendar' },
  { id: 'help', keys: '?', description: 'Show keyboard shortcuts', group: 'General' },
] as const satisfies readonly ShortcutInfo[]

export type ShortcutId = (typeof shortcuts)[number]['id']

export function bindShortcuts(
  handlers: Partial<Record<ShortcutId, Pick<Hotkey, 'handler' | 'when' | 'allowInDialog'>>>,
): Hotkey[] {
  return shortcuts.flatMap(info => {
    const bound = handlers[info.id as ShortcutId]
    return bound ? [{ keys: info.keys, description: info.description, group: info.group, ...bound }] : []
  })
}

const sequenceTimeout = 1000

function normalise(event: KeyboardEvent) {
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
  const parts: string[] = []
  if (event.ctrlKey) parts.push('ctrl')
  if (event.metaKey) parts.push('meta')
  if (event.altKey) parts.push('alt')
  // Shift is already part of a printable key ("?" or "J"), so only named keys track it.
  if (event.shiftKey && event.key.length > 1) parts.push('shift')
  return [...parts, key].join('+')
}

/** Expand `mod` to whichever of ctrl/meta the event used, and lowercase single characters. */
function steps(keys: string) {
  return keys.split(' ').map(step =>
    step
      .split('+')
      .map(part => (part.length === 1 ? part.toLowerCase() : part))
      .join('+'),
  )
}
function matchesStep(step: string, event: KeyboardEvent) {
  const pressed = normalise(event)
  if (step.startsWith('mod+')) {
    const rest = step.slice(4)
    return pressed === `ctrl+${rest}` || pressed === `meta+${rest}`
  }
  return pressed === step
}

export function isTyping(target: EventTarget | null) {
  const element = target as HTMLElement | null
  if (!element || typeof element.closest !== 'function') return false
  return !!element.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')
}
export function dialogOpen() {
  return !!document.querySelector('[role=dialog], [role=alertdialog]')
}

export function useHotkeys(hotkeys: Hotkey[] | (() => Hotkey[])) {
  const compiled = () =>
    (typeof hotkeys === 'function' ? hotkeys() : hotkeys).flatMap(hotkey =>
      (Array.isArray(hotkey.keys) ? hotkey.keys : [hotkey.keys]).map(keys => ({
        hotkey,
        steps: steps(keys),
      })),
    )
  let pending: string[] = []
  let timer: ReturnType<typeof setTimeout> | undefined

  function reset() {
    clearTimeout(timer)
    pending = []
  }
  function onKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return
    if (isTyping(event.target)) return reset()
    const inDialog = dialogOpen()
    const candidates = compiled().filter(
      item => (!inDialog || item.hotkey.allowInDialog) && (item.hotkey.when?.() ?? true),
    )
    const position = pending.length
    const live = candidates.filter(
      item =>
        item.steps.length > position &&
        pending.every((_, index) => item.steps[index] === pending[index]) &&
        matchesStep(item.steps[position]!, event),
    )
    const finished = live.find(item => item.steps.length === position + 1)
    if (finished) {
      reset()
      event.preventDefault()
      finished.hotkey.handler(event)
      return
    }
    if (live.length) {
      pending = [...pending, normalise(event)]
      clearTimeout(timer)
      timer = setTimeout(reset, sequenceTimeout)
      event.preventDefault()
      return
    }
    // A key that breaks a half-typed sequence may still start (or be) another shortcut.
    if (position) {
      reset()
      onKeydown(event)
    }
  }

  onMounted(() => window.addEventListener('keydown', onKeydown))
  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown)
    reset()
  })
  // Validated iframe shortcuts use the same guards without broadcasting a DOM event.
  return { handleKeydown: onKeydown }
}
