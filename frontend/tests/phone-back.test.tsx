import { expect, test } from 'nsh/test'
import { openAt } from './helpers'

const openAndroid = (ready: string, params?: Record<string, unknown>) =>
  openAt('./FixtureApp.tsx', ready, { width: 412, height: 900, platform: 'android', host: { params: { showRoute: true, ...params } } })

test('Android back closes the open message, then the other mailbox, then leaves the app', async () => {
  const app = await openAndroid('text:Re: Two stops for your weekend', { cards: false, initialPath: '/mail/sent' })
  await app.press('text:Re: Two stops for your weekend')
  await app.waitFor('id:reader')
  await app.back()
  await app.waitFor('id:message-list')
  expect(app.shows('id:reader')).toBe(false)
  expect(app.texts()).toContain('/mail/sent')
  await app.back()
  await app.waitUntil(() => app.texts().includes('/mail/inbox'))
  // At the Inbox with nothing open, back is the system's (it leaves the app): the app stays as it is.
  await app.back()
  expect(app.texts()).toContain('/mail/inbox')
})

test('Android back closes a sheet over the message, and leaves the message open', async () => {
  const app = await openAndroid('id:message-1', { cards: false })
  await app.press('id:message-1')
  await app.waitFor('id:reader')
  await app.press('id:action-more')
  await app.waitFor('id:action-more-item-flag')
  await app.back()
  await app.waitFor('id:action-more-item-flag', { state: 'gone' })
  expect(app.shows('id:reader')).toBe(true)
})

test('Android back clears a selection before it closes anything', async () => {
  const app = await openAndroid('id:message-1', { cards: false })
  await app.longPress('id:message-1')
  await app.waitFor('text:1 selected')
  await app.back()
  await app.waitFor('id:bulk-bar', { state: 'gone' })
  expect(app.texts()).toContain('/mail/inbox')
})

test('Android back closes the drawer, then steps from another page to Mail', async () => {
  const app = await openAndroid('id:page-title', { initialPath: '/contacts' })
  await app.press('id:drawer-open')
  await app.waitFor('id:drawer-close')
  await app.back()
  await app.waitFor('id:drawer', { state: 'gone' })
  expect(app.texts()).toContain('/contacts')
  await app.back()
  await app.waitUntil(() => app.texts().includes('/mail/inbox'))
})

test('Android back leaves a settings section for the settings menu', async () => {
  const app = await openAndroid('id:settings-pane', { initialPath: '/settings/appearance' })
  await app.back()
  await app.waitUntil(() => app.texts().includes('/settings'))
  expect(app.shows('id:settings-pane')).toBe(false)
})
