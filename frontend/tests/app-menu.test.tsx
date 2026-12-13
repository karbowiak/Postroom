// The application menu and the shortcut keys as each platform writes them. Windows and Linux show
// the menus as a bar in the top bar (nsh/base MenuBar), which tests can open; macOS's menu bar is the
// system's, so there the tests press the keys its items show. The keymap takes a key before the
// menu does, so a command runs once. tests/keys.test.ts checks the menu's structure.
import { expect, test } from 'nsh/test'
import { openAt } from './helpers'
import type { App } from './helpers'

const openOn = (platform: 'macos' | 'windows' | 'linux' | 'web', width = 1440) =>
  openAt('./FixtureApp.tsx', 'id:message-2', { width, platform, host: { params: { cards: false } } })

const count = (app: { texts(): string[] }, text: string) => app.texts().filter(t => t === text).length

/**
 * A `--target` run takes a desktop's `platform` but runs as its own OS, so each test checks what the
 * app runs as: Windows and Linux show the menu bar; a desktop app has a window, a browser none.
 */
const onWindows = (app: App) => app.shows('id:app-menu-bar')
const onDesktop = (app: App) => {
  try {
    return app.window('main').state() !== null
  } catch {
    // A browser has no windows of the app's own.
    return false
  }
}

test('on Windows the top bar has the menus, with Ctrl keys, and their items run the commands', async () => {
  const app = await openOn('windows')
  if (!onWindows(app)) return
  for (const title of ['File', 'Edit', 'View', 'Message', 'Help']) expect(app.texts()).toContain(title)
  // The bar leaves the pages and the search their room.
  const bar = app.layout('id:app-menu-bar')!
  expect(bar.x + bar.width).toBeLessThan(app.layout('id:nav-mail')!.x)
  expect(app.layout('id:nav-contacts')!.x + app.layout('id:nav-contacts')!.width).toBeLessThan(app.layout('id:search-trigger')!.x)
  // Without an open message the message commands are off.
  await app.press('text:Message')
  await app.waitFor('text:Reply All')
  expect(app.enabled('text:Reply All')).toBe(false)
  await app.keyboard.press('escape')
  await app.waitFor('text:Reply All', { state: 'gone' })
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  await app.press('text:Message')
  await app.waitFor('text:Reply All')
  for (const keys of ['Ctrl+R', 'Ctrl+Shift+R', 'Ctrl+Shift+F', 'Ctrl+Shift+A', 'Ctrl+Shift+J', 'Ctrl+Shift+U', 'Ctrl+Shift+L']) expect(app.texts()).toContain(keys)
  await app.press('text:Mark as Read')
  await app.waitFor('text:Reply All', { state: 'gone' })
  // The message is read now, so the item offers the other way.
  await app.press('text:Message')
  await app.waitFor('text:Mark as Unread')
  await app.press('text:Reply All')
  await app.waitFor('id:composer')
})

test('on Windows File ends with Settings and the platform\'s quit item, and Help with updates and About', async () => {
  const app = await openOn('windows')
  if (!onWindows(app)) return
  await app.press('text:File')
  await app.waitFor('text:New Message')
  // The quit role's label and key are the platform's.
  for (const text of ['Ctrl+N', 'Close Window', 'Ctrl+W', 'Settings', 'Ctrl+,', 'Alt+F4']) expect(app.texts()).toContain(text)
  await app.press('text:Settings')
  await app.waitFor('id:settings-page')
  await app.press('text:Help')
  await app.waitFor('text:Keyboard Shortcuts')
  for (const text of ['Ctrl+/', 'Postroom Documentation', 'Report an Issue', 'Check for Updates…', 'About Postroom']) expect(app.texts()).toContain(text)
  await app.press('text:Postroom Documentation')
  expect(app.openedUrls()).toEqual(['https://github.com/karbowiak/Postroom/blob/main/docs/index.md'])
  await app.press('text:Help')
  await app.press('text:Keyboard Shortcuts')
  await app.waitFor('id:shortcut-help')
})

test('macOS keeps the menus in its menu bar, and their keys run each command once', async () => {
  const app = await openOn('macos')
  expect(app.shows('id:app-menu-bar')).toBe(false)
  // A browser keeps these keys.
  if (!onDesktop(app)) return
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  await app.keyboard.press('mod+shift+j')
  await app.waitFor('text:Marked as junk')
  expect(count(app, 'Marked as junk')).toBe(1)
  expect(app.shows('id:message-2')).toBe(false)
  await app.keyboard.press('mod+2')
  await app.waitFor('id:calendar-page')
  await app.keyboard.press('mod+1')
  await app.waitFor('id:message-4')
  await app.keyboard.press('ctrl+cmd+s')
  await app.waitFor('id:sidebar-expand')
  await app.keyboard.press('ctrl+cmd+s')
  await app.waitFor('id:mailboxes')
  await app.keyboard.press('mod+n')
  await app.waitFor('id:composer')
  // With the composer open the page's commands wait.
  await app.keyboard.press('mod+,')
  expect(app.shows('id:settings-page')).toBe(false)
})

test('Close Window, a menu item only, hides the window while the tray keeps the app', async () => {
  const app = await openOn('macos')
  if (!onDesktop(app)) return
  await app.keyboard.press('mod+w')
  await app.waitUntil(() => app.window('main').state()?.visible === false)
})

test('on a Mac the shortcut sheet writes keys with Apple\'s symbols', async () => {
  const mac = await openOn('macos')
  if (!onDesktop(mac)) return
  await mac.keyboard.press('shift+/')
  await mac.waitFor('id:shortcut-help')
  for (const keys of ['⌥←', '⇧⌘J', '⌘K', '⌫', '⌦', '⎋', '⇧↓', '⌃⇥', '⌘[', '?', '!', '/', 'G', 'then']) expect(mac.texts()).toContain(keys)
  for (const keys of ['Alt+←', 'Ctrl+K', 'Backspace', 'Esc']) expect(mac.texts()).not.toContain(keys)
})

test('on Windows the shortcut sheet writes keys with words', async () => {
  const windows = await openOn('windows')
  if (!onWindows(windows)) return
  await windows.keyboard.press('shift+/')
  await windows.waitFor('id:shortcut-help')
  for (const keys of ['Alt+←', 'Ctrl+Shift+J', 'Ctrl+K', 'Backspace', 'Del', 'Esc', 'Shift+↓', 'Ctrl+Tab', 'F9']) expect(windows.texts()).toContain(keys)
  for (const keys of ['⌥←', '⌘K', '⌫']) expect(windows.texts()).not.toContain(keys)
})

test('a browser\'s shortcut sheet leaves out the keys the browser keeps', async () => {
  const web = await openOn('web')
  if (onDesktop(web)) return
  await web.keyboard.press('shift+/')
  await web.waitFor('id:shortcut-help')
  // ⌘N, ⌘R and Back are the browser's.
  for (const label of ['New message', 'Reply', 'Go back', 'Go to Mail']) expect(web.texts()).not.toContain(label)
  expect(web.texts()).toContain('Move to Junk')
})
