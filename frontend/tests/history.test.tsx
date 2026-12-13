import { expect, open, test } from 'nsh/test'
import { fromAccountMenu } from './helpers'
import type { App } from './helpers'

// ⌘[ and ⌘] go back and forward on the desktops, as the mouse's side buttons do. In a browser its own
// Back and Forward move through the addresses; only a web run has a browser forward, so a forward
// with nothing ahead tells the two apart without moving.
const browsers = new WeakMap<App, boolean>()
const inBrowser = async (app: App) => {
  if (!browsers.has(app)) browsers.set(app, await app.forward().then(() => true, () => false))
  return browsers.get(app)!
}
const back = async (app: App) => (await inBrowser(app)) ? app.back() : app.keyboard.press('mod+[')
const forward = async (app: App) => (await inBrowser(app)) ? app.forward() : app.keyboard.press('mod+]')

test('back and forward retrace mail, an event card and its dialog', async () => {
  const app = await open('../App.tsx', { width: 1440, height: 900, platform: 'macos' })
  await app.setViewport(1440, 900)
  await app.waitFor('id:message-2')
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')

  await app.press('id:nav-calendar')
  await app.waitFor('label:Climbing >> nth=0')
  await app.press('label:Climbing >> nth=0')
  await app.waitFor('id:event-card')
  await app.press('label:Open event')
  await app.waitFor('id:event-dialog')

  // Back closes the dialog and brings the card back beside the event.
  await back(app)
  await app.waitFor('id:event-dialog', { state: 'gone' })
  await app.waitFor('id:event-card')
  // Back closes the card, then returns to the message that was open.
  await back(app)
  await app.waitFor('id:event-card', { state: 'gone' })
  expect(app.shows('id:calendar-month')).toBe(true)
  await back(app)
  await app.waitFor('text:tickets@northline.example')

  // Forward goes the same way again.
  await forward(app)
  await app.waitFor('id:calendar-month')
  await forward(app)
  await app.waitFor('id:event-card')
  // In a browser run, the test's back() dismissed the dialog as Escape does, which replaces its
  // address rather than leaving it ahead; the desktops' history keeps it.
  if (await inBrowser(app)) return
  await forward(app)
  await app.waitFor('id:event-dialog')
})

test('back returns from settings sections to the page before', async () => {
  const app = await open('../App.tsx', { width: 1440, height: 900, platform: 'macos' })
  await app.setViewport(1440, 900)
  await app.waitFor('id:message-2')
  await fromAccountMenu(app, 'settings')
  await app.waitFor('id:settings-page')
  await app.press('id:settings-nav-tags')
  await app.waitFor('id:tag-new')
  await back(app)
  await app.waitFor('id:tag-new', { state: 'gone' })
  expect(app.shows('id:settings-page')).toBe(true)
  await back(app)
  await app.waitFor('id:message-2')
})
