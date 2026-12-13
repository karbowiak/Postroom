import { expect, test } from 'nsh/test'
import { fromAccountMenu, openAt } from './helpers'

// The fixture user signs in as alex@postroom.example; their Personal mailbox's address,
// alex@fieldnotes.example, is on their own card in the address book (Alex Morgan, 107).
const openWide = () => openAt('../App.tsx', 'id:account-menu', { width: 1440, height: 900 })

test('the account menu shows who is signed in and opens the secondary pages', async () => {
  const app = await openWide()
  expect(app.accessibility('id:account-menu')?.label).toBe('Account: Alex Morgan')
  expect(app.shows('id:nav-settings')).toBe(false)
  await app.press('id:account-menu')
  await app.waitFor('id:account-menu-header')
  expect(app.texts()).toContain('alex@postroom.example')
  for (const item of ['mcp', 'activity', 'settings', 'color-mode', 'card', 'sign-out']) expect(app.shows(`id:account-menu-item-${item}`)).toBe(true)
  expect(app.shows('id:color-mode')).toBe(false)
  await app.press('id:account-menu-item-settings')
  await app.waitFor('id:settings-page')
})

test('My contact card opens the card that has one of the user\'s addresses', async () => {
  const app = await openWide()
  await fromAccountMenu(app, 'card')
  await app.waitFor('id:contact-name')
  expect(app.texts()).toContain('alex@fieldnotes.example')
})

test('narrower windows keep the pages in the drawer', async () => {
  const app = await openAt('../App.tsx', 'id:drawer-open', { width: 900, height: 800 })
  expect(app.shows('id:account-menu')).toBe(false)
  await app.press('id:drawer-open')
  await app.waitFor('id:drawer-settings')
})
