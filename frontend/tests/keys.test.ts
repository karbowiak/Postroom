// Unit tests for the shortcut keys as each platform writes them (data/keys.ts), the shortcut
// table's keys per platform (state/shortcuts.ts), the capture rule that keeps macOS from beeping,
// and the application menu's structure (shell/AppMenu.tsx).
import { keymap } from 'nsh'
import { expect, test } from 'nsh/test'
import type { MenuItem } from 'nsh/desktop'
import { keyLabel, keyStyle, shortcutSteps, shortcutText } from '../data/keys'
import { appMenu } from '../shell/AppMenu'
import type { AppMenuHost } from '../shell/AppMenu'
import type { Commands } from '../shell/commands'
import { hintKeys, menuShortcut, shiftAlone, shortcutKeys, shortcuts, typedCapture } from '../state/shortcuts'
import type { ShortcutId } from '../state/shortcuts'

test('writes keys with Apple\'s symbols on Apple platforms and with words elsewhere', () => {
  const both = (stroke: string) => [keyLabel(stroke, 'apple'), keyLabel(stroke, 'pc')]
  expect(both('mod+k')).toEqual(['⌘K', 'Ctrl+K'])
  expect(both('mod+shift+j')).toEqual(['⇧⌘J', 'Ctrl+Shift+J'])
  // Apple's order is ⌃⌥⇧⌘, whatever order the keystroke names them in.
  expect(both('cmd+ctrl+a')).toEqual(['⌃⌘A', keyLabel('cmd+ctrl+a', 'pc')])
  expect(both('ctrl+shift+tab')).toEqual(['⌃⇧⇥', 'Ctrl+Shift+Tab'])
  expect(both('alt+left')).toEqual(['⌥←', 'Alt+←'])
  expect(both('shift+down')).toEqual(['⇧↓', 'Shift+↓'])
  expect(both('backspace')).toEqual(['⌫', 'Backspace'])
  expect(both('delete')).toEqual(['⌦', 'Del'])
  expect(both('escape')).toEqual(['⎋', 'Esc'])
  expect(both('enter')).toEqual(['↩', 'Enter'])
  expect(both('f6')).toEqual(['F6', 'F6'])
  expect(both('shift+f6')).toEqual(['⇧F6', 'Shift+F6'])
  expect(both('mod+,')).toEqual(['⌘,', 'Ctrl+,'])
  expect(both('mod+[')).toEqual(['⌘[', 'Ctrl+['])
  expect(both('j')).toEqual(['J', 'J'])
  // A key that Shift makes a character shows the character, as menus do.
  expect(both('shift+/')).toEqual(['?', '?'])
  expect(both('shift+1')).toEqual(['!', '!'])
  expect(both('mod+shift+/')).toEqual(['⌘?', 'Ctrl+?'])
  expect(shortcutSteps('g i', 'apple')).toEqual(['G', 'I'])
  expect(shortcutText('g i', 'pc')).toBe('G then I')
  expect(shortcutText('mod+k', 'apple')).toBe('⌘K')
})

test('follows nsh: its style where the app runs, and its labels for keys without Shift\'s characters', () => {
  // A headless run is iOS, which writes keys as macOS does.
  expect(keyStyle()).toBe('apple')
  const strokes = shortcuts.flatMap(item => [...item.keys, ...shortcutKeys(item.id)])
    .filter(keys => !keys.includes(' ') && !/^shift\+[^a-z]$/.test(keys) && !/\+shift\+[^a-z]$/.test(keys))
  for (const stroke of new Set(strokes)) expect(`${stroke} ${keyLabel(stroke)}`).toBe(`${stroke} ${keymap.label(stroke)}`)
})

test('every key of the table is a keystroke nsh takes, in both styles', () => {
  for (const item of shortcuts) {
    for (const style of ['apple', 'pc'] as const) {
      for (const keys of shortcutKeys(item.id, style)) {
        for (const step of keys.split(' ')) expect(() => keymap.label(step)).not.toThrow()
      }
    }
  }
})

test('gives the command keys outside a browser, and the menu a key with Command or Control', () => {
  expect(shortcutKeys('reply')).toEqual(['mod+r'])
  expect(shortcutKeys('junk')).toEqual(['shift+1', 'mod+shift+j'])
  expect(shortcutKeys('archive', 'apple')).toEqual(['ctrl+cmd+a'])
  expect(shortcutKeys('archive', 'pc')).toEqual(['ctrl+shift+a'])
  expect(menuShortcut('search')).toBe('mod+k')
  expect(menuShortcut('junk')).toBe('mod+shift+j')
  expect(menuShortcut('toggleSidebar', 'pc')).toBe('f9')
  // Plain keys stay out of the menu, which would take them from text fields.
  expect(menuShortcut('trash')).toBe(undefined)
  expect(menuShortcut('next')).toBe(undefined)
  expect(hintKeys('trash')).toBe('backspace')
  expect(hintKeys('junk')).toBe('shift+1')
})

test('on macOS the outer view takes every key only while Shift alone is held and nothing has the focus', () => {
  const held = (modifiers: Partial<{ control: boolean; alt: boolean; shift: boolean; platform: boolean }>) =>
    ({ modifiers: { control: false, alt: false, shift: false, platform: false, altGraph: false, ...modifiers } })
  expect(shiftAlone(held({ shift: true }))).toBe(true)
  expect(shiftAlone(held({}))).toBe(false)
  expect(shiftAlone(held({ shift: true, platform: true }))).toBe(false)
  expect(shiftAlone(held({ shift: true, control: true }))).toBe(false)
  expect(shiftAlone(held({ shift: true, alt: true }))).toBe(false)
  expect(typedCapture(true, false, 'macos')).toBe('all')
  expect(typedCapture(false, false, 'macos')).toBe('none')
  // A focused control keeps Shift+Tab and its own keys.
  expect(typedCapture(true, true, 'macos')).toBe('none')
  for (const os of ['windows', 'linux', 'web', 'ios']) expect(typedCapture(true, false, os)).toBe('none')
})

/** Commands with a message open or not, for the menu's structure. */
function fakeCommands(state: { idle?: boolean; messages?: boolean; answer?: boolean; read?: 'read' | 'unread'; flag?: 'flag' | 'unflag'; junk?: 'junk' | 'not-junk' } = {}) {
  const ran: string[] = []
  const commands = {
    run: (id: ShortcutId) => ran.push(id),
    idle: () => state.idle ?? true,
    view: () => 'mail',
    hasMessages: () => state.messages ?? false,
    canAnswer: () => state.answer ?? false,
    readKind: () => state.read ?? 'read',
    flagKind: () => state.flag ?? 'flag',
    junkKind: () => state.junk ?? 'junk',
    sidebar: () => ({ available: true, shown: true }),
    history: { back: () => true, forward: () => true, canGoBack: () => false, canGoForward: () => false },
    navigatePath: (path: string) => { ran.push(path); return true },
    go: (view: string) => ran.push(view),
  }
  return { commands: commands as unknown as Commands, ran }
}
const host = (os: AppMenuHost['os']): AppMenuHost => ({ os, updatable: true, checkForUpdates: () => {}, closeWindow: () => {}, openUrl: () => {} })
type Item = Exclude<MenuItem, { type: 'separator' }>
const titled = (menu: MenuItem[], label: string) => (menu.find(item => 'label' in item && item.label === label) as Item | undefined)?.submenu as MenuItem[] | undefined
const describeItems = (items: readonly (MenuItem | null | undefined | false)[] | undefined) =>
  (items ?? []).filter(Boolean).map(item => 'type' in (item as object) ? '—' : (item as Item).role ?? `${(item as Item).label}${(item as Item).shortcut ? ' ' + (item as Item).shortcut : ''}${(item as Item).disabled ? ' (off)' : ''}`)

test('the macOS menu: the app menu, File, Edit, View, Message, Window and Help', () => {
  const { commands, ran } = fakeCommands()
  const menu = appMenu(commands, host('macos'))
  expect(menu.map(item => (item as Item).label)).toEqual(['Postroom', 'File', 'Edit', 'View', 'Message', 'Window', 'Help'])
  expect(describeItems(titled(menu, 'Postroom'))).toEqual(['about', 'Check for Updates…', '—', 'Settings… mod+,', '—', 'hide', 'hideOthers', 'showAll', '—', 'quit'])
  expect(describeItems(titled(menu, 'File'))).toEqual(['New Message mod+n', '—', 'Close Window mod+w'])
  expect(describeItems(titled(menu, 'Edit'))).toEqual(['undo', 'redo', '—', 'cut', 'copy', 'paste', 'selectAll'])
  expect(describeItems(titled(menu, 'View'))).toEqual(['Mail mod+1', 'Calendar mod+2', 'Contacts mod+3', 'MCP', 'Activity', '—',
    'Back mod+[ (off)', 'Forward mod+] (off)', '—', 'Search… mod+k', 'Hide Sidebar ctrl+cmd+s'])
  // Without a message the message commands are off.
  expect(describeItems(titled(menu, 'Message'))).toEqual(['Reply mod+r (off)', 'Reply All mod+shift+r (off)', 'Forward mod+shift+f (off)', '—',
    'Archive ctrl+cmd+a (off)', 'Move to Junk mod+shift+j (off)', 'Move to Trash (off)', '—', 'Mark as Read mod+shift+u (off)', 'Flag mod+shift+l (off)'])
  // Only the Window menu holds window roles, so macOS lists the windows there and nowhere else.
  const windowRoles = ['minimize', 'zoom', 'toggleFullScreen', 'close']
  for (const item of menu) {
    const roles = describeItems((item as Item).submenu).filter(role => windowRoles.includes(role))
    expect(`${(item as Item).label}: ${roles.length > 0}`).toBe(`${(item as Item).label}: ${(item as Item).label === 'Window'}`)
  }
  expect(describeItems(titled(menu, 'Help'))).toEqual(['Keyboard Shortcuts mod+/', '—', 'Postroom Documentation', 'Report an Issue'])
  // The items run the shortcuts' commands.
  ;(titled(menu, 'View')!.find(item => (item as Item).label === 'Calendar') as Item).onSelect!()
  ;(titled(menu, 'View')!.find(item => (item as Item).label === 'MCP') as Item).onSelect!()
  expect(ran).toEqual(['goCalendar', 'mcp'])
})

test('the message commands follow the open message, and Windows and Linux end File and Help as they do', () => {
  const { commands } = fakeCommands({ messages: true, answer: true, read: 'unread', flag: 'unflag', junk: 'not-junk' })
  const mac = appMenu(commands, host('macos'))
  expect(describeItems(titled(mac, 'Message'))).toEqual(['Reply mod+r', 'Reply All mod+shift+r', 'Forward mod+shift+f', '—',
    'Archive ctrl+cmd+a', 'Not Junk mod+shift+j', 'Move to Trash', '—', 'Mark as Unread mod+shift+u', 'Unflag mod+shift+l'])
  for (const os of ['windows', 'linux'] as const) {
    const menu = appMenu(commands, host(os))
    expect(menu.map(item => (item as Item).label)).toEqual(['File', 'Edit', 'View', 'Message', 'Help'])
    expect(describeItems(titled(menu, 'File'))).toEqual(['New Message mod+n', '—', 'Close Window mod+w', '—', 'Settings mod+,', '—', 'quit'])
    expect(describeItems(titled(menu, 'Help'))).toEqual(['Keyboard Shortcuts mod+/', '—', 'Postroom Documentation', 'Report an Issue', '—', 'Check for Updates…', 'About Postroom'])
    expect(describeItems(titled(menu, 'View'))).toContain('Hide Sidebar f9')
    expect(describeItems(titled(menu, 'Message'))).toContain('Archive ctrl+shift+a')
  }
  // A dialog over the page turns the page's commands off; the web app, which the server updates, has no Check for Updates….
  const { commands: busy } = fakeCommands({ idle: false })
  const menu = appMenu(busy, { ...host('macos'), updatable: false })
  expect(describeItems(titled(menu, 'Postroom'))).toEqual(['about', '—', 'Settings… mod+, (off)', '—', 'hide', 'hideOthers', 'showAll', '—', 'quit'])
  expect(describeItems(titled(menu, 'File'))[0]).toBe('New Message mod+n (off)')
})
