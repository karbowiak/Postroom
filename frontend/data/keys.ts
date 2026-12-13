// Shortcut keys as each platform writes them: the one formatter behind the shortcut sheet, key hints,
// tooltips and the shortcuts the application menu shows. Keystrokes are nsh/keymap's (`mod+shift+k`,
// `alt+left`, `shift+/`), and a sequence is keystrokes separated by spaces (`g i`).
import { keymap, platform } from 'nsh'

/** Apple's symbols (⌥←, ⇧⌘K, ⌫) or the words Windows and Linux use (Alt+←, Ctrl+Shift+K, Backspace). */
export type KeyStyle = 'apple' | 'pc'

let detected: KeyStyle | undefined

/**
 * The style where the app runs: Apple's on macOS and iOS, and in a browser on a Mac, iPhone or iPad;
 * words on Windows, Linux, Android and other browsers. nsh decides, as it does for `mod` and its menus:
 * its own label of `mod` is ⌘ exactly where Apple's conventions apply.
 */
export function keyStyle(): KeyStyle {
  return detected ??= keymap.label('mod+a').startsWith('⌘') ? 'apple' : 'pc'
}

/** What a key types with Shift on the US layout, by which keystrokes name it: `shift+/` is `?`. */
const shifted: Record<string, string> = {
  '1': '!', '2': '@', '3': '#', '4': '$', '5': '%', '6': '^', '7': '&', '8': '*', '9': '(', '0': ')',
  '-': '_', '=': '+', '[': '{', ']': '}', '\\': '|', ';': ':', "'": '"', ',': '<', '.': '>', '/': '?', '`': '~',
}

/** Named keys, Apple's symbol and the other platforms' word (nsh's own labels, which menus show). */
const named: Record<string, [apple: string, pc: string]> = {
  escape: ['⎋', 'Esc'], esc: ['⎋', 'Esc'],
  enter: ['↩', 'Enter'], return: ['↩', 'Enter'],
  tab: ['⇥', 'Tab'],
  space: ['Space', 'Space'],
  backspace: ['⌫', 'Backspace'],
  delete: ['⌦', 'Del'], del: ['⌦', 'Del'],
  insert: ['Help', 'Ins'],
  up: ['↑', '↑'], arrowup: ['↑', '↑'],
  down: ['↓', '↓'], arrowdown: ['↓', '↓'],
  left: ['←', '←'], arrowleft: ['←', '←'],
  right: ['→', '→'], arrowright: ['→', '→'],
  home: ['↖', 'Home'], end: ['↘', 'End'],
  pageup: ['⇞', 'PgUp'], pagedown: ['⇟', 'PgDn'],
  plus: ['+', '+'], minus: ['-', '-'],
}

/** The word for the Command modifier off Apple's platforms (`cmd`, rarely bound: the system's key there). */
const commandWord = () => platform.os === 'windows' ? 'Win' : platform.os === 'web' ? 'Meta' : 'Super'

/**
 * One keystroke as the platform writes it. Apple's style puts the modifiers' symbols first, in
 * Apple's order (⌃⌥⇧⌘), with the key after them: `mod+shift+k` is ⇧⌘K, `alt+left` ⌥←. The other
 * style joins words with `+`: Ctrl+Shift+K, Alt+←. `mod` is ⌘ in Apple's style and Ctrl in the other.
 * A key that Shift turns into a character shows that character, as menus do: `shift+/` is `?`.
 */
export function keyLabel(stroke: string, style: KeyStyle = keyStyle()): string {
  const parts = stroke.toLowerCase().split('+')
  let key = parts.pop() ?? ''
  const held = { ctrl: false, alt: false, shift: false, cmd: false }
  for (const part of parts) {
    if (part === 'mod' || part === 'cmdorctrl') held[style === 'apple' ? 'cmd' : 'ctrl'] = true
    else if (part === 'cmd' || part === 'command' || part === 'meta' || part === 'super' || part === 'win') held.cmd = true
    else if (part === 'ctrl' || part === 'control') held.ctrl = true
    else if (part === 'alt' || part === 'option' || part === 'opt') held.alt = true
    else if (part === 'shift') held.shift = true
  }
  if (held.shift && shifted[key]) {
    key = shifted[key]!
    held.shift = false
  }
  const name = named[key]?.[style === 'apple' ? 0 : 1] ?? key.toUpperCase()
  if (style === 'apple') {
    return (held.ctrl ? '⌃' : '') + (held.alt ? '⌥' : '') + (held.shift ? '⇧' : '') + (held.cmd ? '⌘' : '') + name
  }
  const words = [held.ctrl && 'Ctrl', held.alt && 'Alt', held.shift && 'Shift', held.cmd && commandWord()].filter(Boolean)
  return [...words, name].join('+')
}

/** A shortcut's keystrokes, each as the platform writes it: `g i` is G, then I. */
export const shortcutSteps = (keys: string, style: KeyStyle = keyStyle()) => keys.split(' ').map(step => keyLabel(step, style))

/** A shortcut in a line of text, for hints and tooltips: ⌘K, or "G then I" for a sequence. */
export const shortcutText = (keys: string, style: KeyStyle = keyStyle()) => shortcutSteps(keys, style).join(' then ')
