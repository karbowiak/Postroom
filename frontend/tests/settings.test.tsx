import { expect, test } from 'nsh/test'
import { openAt, readout } from './helpers'
import type { App } from './helpers'

const openSettings = (width = 1440, height = 900, entry = './SettingsProbe.tsx') => openAt(entry, 'id:settings-page', { width, height })
const path = (app: App) => readout(app, 'path')

test('the menu switches sections and the route follows', async () => {
  const app = await openSettings()
  await app.waitFor('id:settings-nav-profile')
  // /settings opens the first section beside the menu on a wide screen.
  expect(app.texts()).toContain('Your name and sign-in email, and the data Postroom stores for you.')
  await app.press('id:settings-nav-accounts')
  await app.waitFor('text:Mail, calendars and contacts from your providers.')
  expect(path(app)).toBe('/settings/accounts')
  // Administration is listed for an administrator.
  await app.waitFor('id:settings-nav-users')
  await app.press('id:settings-nav-audit')
  await app.waitFor('text:Account changes and administrative actions.')
  expect(path(app)).toBe('/settings/audit')
  await app.press('id:settings-nav-about')
  expect(path(app)).toBe('/settings/about')
})

test('a medium window picks sections from the header', async () => {
  const app = await openSettings(900, 800)
  expect(app.shows('id:settings-nav')).toBe(false)
  expect(app.shows('id:settings-section-select')).toBe(true)
})

test('interface size applies at once to text already on screen', async () => {
  const app = await openSettings()
  await app.press('id:settings-nav-appearance')
  await app.waitFor('id:settings-section-appearance')
  const title = () => app.layout('id:settings-title')!.height
  const before = title()
  await app.press('label:Interface size >> label:Larger')
  await app.waitUntil(() => title() > before)
  await app.press('label:Interface size >> label:Small')
  await app.waitUntil(() => title() < before)
})

test('appearance applies the color mode and the accent', async () => {
  const app = await openSettings()
  await app.press('id:settings-nav-appearance')
  await app.waitFor('id:settings-section-appearance')
  const card = () => app.viewStyle('id:settings-pane')?.backgroundColor
  const selected = () => app.viewStyle('id:settings-nav-appearance')?.backgroundColor
  await app.press('label:Color mode >> label:Light')
  await app.waitUntil(() => !!card()?.toLowerCase().startsWith('#ffffff'))
  const light = card()
  expect(light?.toLowerCase().startsWith('#ffffff')).toBe(true)
  await app.press('label:Color mode >> label:Dark')
  await app.waitUntil(() => card() !== light)
  const dark = card()

  // An accent preset retints the accent-mixed tokens (the selected menu item).
  const before = selected()
  await app.press('id:accent-rose')
  await app.waitUntil(() => selected() !== before)
  // Appearance saves to the account (PUT /api/settings/appearance) after a short pause.
  await app.waitFor('text:Saved to your account')
  // A scheme family replaces the surfaces.
  const roseCard = card()
  await app.press('id:scheme-dracula')
  await app.waitUntil(() => card() !== roseCard)

  // Reset gives the built-in theme back; the mode returns to the system's.
  await app.press('id:appearance-reset')
  await app.waitUntil(() => card() === dark)
  await app.press('label:Color mode >> label:System')
})

test('on a phone, /settings is the menu and each section has a way back', async () => {
  const app = await openSettings(390, 800)
  await app.waitFor('id:settings-nav-profile')
  expect(app.shows('id:settings-pane')).toBe(false)
  expect(app.texts()).toContain('Settings')
  await app.press('id:settings-nav-tags')
  await app.waitFor('id:settings-back')
  expect(path(app)).toBe('/settings/tags')
  expect(app.shows('id:settings-nav')).toBe(false)
  expect(app.texts()).toContain('Tags & bundles')
  await app.press('id:settings-back')
  await app.waitFor('id:settings-nav-profile')
  expect(path(app)).toBe('/settings')
})

test('on a phone, the menu is padded and a section sits on the page without a card', async () => {
  const app = await openSettings(390, 800)
  await app.waitFor('id:settings-nav-profile')
  const page = app.layout('id:settings-page')!
  expect(app.layout('id:settings-nav-profile')!.x - page.x).toBeGreaterThanOrEqual(16)
  await app.press('id:settings-nav-profile')
  await app.waitFor('id:settings-pane')
  const pane = app.layout('id:settings-pane')!
  expect(pane.x).toBe(page.x)
  expect(pane.width).toBe(page.width)
})

test('a scheme with a published palette links to its source', async () => {
  const app = await openSettings()
  await app.press('id:settings-nav-appearance')
  await app.waitFor('id:scheme-postroom')
  expect(app.shows('id:scheme-source')).toBe(false)
  await app.press('id:scheme-nord')
  await app.waitFor('id:scheme-source')
  expect(app.shows('label:Nord palette')).toBe(true)
  // Mode and Corners still switch by label.
  await app.press('label:Corners >> label:Square')
  await app.press('label:Color mode >> label:System')
})
