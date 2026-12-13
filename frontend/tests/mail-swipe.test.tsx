import { expect, test } from 'nsh/test'
import { headless, openAt } from './helpers'
import type { App } from './helpers'

const openPhone = (entry: string, ready: string, width = 390, height = 844, params?: Record<string, unknown>) =>
  openAt(entry, ready, { width, height, ...(params ? { host: { params } } : {}) })
/** Holds a drag mid-way, where the host can (headless, not the web or macOS targets). */
const hold = (app: App, selector: string, x: number) => app.dragAndHold(selector, { x }).then(() => true, (error: Error & { code?: string }) => {
  // The web and macOS agents reject it without a `code`.
  if (error.code === 'ERR_NSH_TEST_UNSUPPORTED' || /dragAndHold` runs headless/.test(error.message)) return false
  throw error
})
const shown = (app: App, id: string) => app.waitFor('id:' + id)
const gone = (app: App, id: string) => app.waitFor('id:' + id, { state: 'gone' })

test('on a phone a left swipe past the first stop archives a card, with Undo', async () => {
  const app = await openPhone('../App.tsx', 'id:message-2')
  await app.drag('id:message-2', { x: -120 })
  await app.waitFor('text:Message archived')
  await gone(app, 'message-2')
  expect(app.shows('id:reader')).toBe(false)
  await app.press('text:Undo')
  await shown(app, 'message-2')
})

test('a longer left swipe deletes the card', async () => {
  const app = await openPhone('../App.tsx', 'id:message-102')
  await app.drag('id:message-102', { x: -230 })
  await app.waitFor('text:Moved to Deleted')
  await gone(app, 'message-102')
})

test('a right swipe marks the card read, and a longer one moves it to Junk', async () => {
  const app = await openPhone('../App.tsx', 'id:message-2')
  await app.drag('id:message-2', { x: 110 })
  await app.waitFor('text:Marked as read')
  // Read state keeps the card in the list.
  expect(app.shows('id:message-2')).toBe(true)
  await app.drag('id:message-102', { x: 230 })
  await app.waitFor('text:Marked as junk')
  await gone(app, 'message-102')
})

test('a short swipe snaps back and does nothing', async () => {
  const app = await openPhone('../App.tsx', 'id:message-2')
  await app.drag('id:message-2', { x: -50 })
  await gone(app, 'swipe-actions-2')
  expect(app.shows('id:message-2')).toBe(true)
  expect(app.texts()).not.toContain('Message archived')
  expect(app.shows('id:reader')).toBe(false)
})

test('a vertical drag is not a row swipe', async () => {
  const app = await openPhone('../App.tsx', 'id:message-2')
  const before = app.layout('id:message-2')!.y
  await app.drag('id:message-2', { x: -30, y: -200 })
  // A finger's vertical drag still scrolls the list (a mouse drag never scrolls).
  if (await headless(app)) await app.waitUntil(() => app.layout('id:message-2')!.y < before - 100)
  expect(app.shows('id:swipe-actions-2')).toBe(false)
  expect(app.texts()).not.toContain('Message archived')
  expect(app.texts()).not.toContain('Marked as junk')
})

test('mid-swipe the row shows the armed action, Archive then Delete', async () => {
  const app = await openPhone('../App.tsx', 'id:message-2')
  if (!await hold(app, 'id:message-2', -40)) return
  await shown(app, 'swipe-actions-2')
  const idle = app.viewStyle('id:swipe-actions-2')?.backgroundColor
  await app.drop()
  await gone(app, 'swipe-actions-2')

  await app.dragAndHold('id:message-2', { x: -120 })
  const archive = app.viewStyle('id:swipe-actions-2')?.backgroundColor
  expect(archive).toBeTruthy()
  expect(archive).not.toBe(idle)
  await app.drop()
  await app.waitFor('text:Message archived')
  await gone(app, 'message-2')

  await app.dragAndHold('id:message-102', { x: -230 })
  expect(app.viewStyle('id:swipe-actions-102')?.backgroundColor).not.toBe(archive)
  expect(app.texts()).toContain('Delete')
  await app.drop()
  await app.waitFor('text:Moved to Deleted')
})

test('a tap still opens and a long press still selects', async () => {
  const opened = await openPhone('../App.tsx', 'id:message-2')
  await opened.press('id:message-2')
  await opened.waitFor('id:reader')

  const app = await openPhone('../App.tsx', 'id:message-2')
  await app.longPress('id:message-2')
  await app.waitFor('text:1 selected')
  await app.press('id:message-102')
  await app.waitFor('text:2 selected')
  // A swipe while selecting still files just that message.
  await app.drag('id:message-2', { x: -120 })
  await app.waitFor('text:Message archived')
  await app.waitFor('text:1 selected')
})

// The pull's reload itself is the Refresh button's (state/mailNav.ts usePullRefresh); fixtures answer at once.
test('pulling a list down from its top neither opens nor selects a row', async () => {
  for (const [params, list, row] of [[undefined, 'cards-list', 'message-2'], [{ initialPath: '/mail/all' }, 'message-list', 'message-1']] as const) {
    const app = await openPhone(params ? './FixtureApp.tsx' : '../App.tsx', 'id:' + row, 390, 844, params)
    await app.drag('id:' + list, { y: 220 })
    await app.waitFor('id:' + row)
    expect(app.shows('id:reader')).toBe(false)
    expect(app.shows('id:bulk-bar')).toBe(false)
  }
})

test('the classic list swipes its rows too', async () => {
  const app = await openPhone('./FixtureApp.tsx', 'id:message-1', 390, 844, { cards: false })
  await app.drag('id:message-1', { x: -120 })
  await app.waitFor('text:Message archived')
  await gone(app, 'message-1')
  await app.press('id:message-2')
  await shown(app, 'reader')
})

test('desktop widths do not swipe', async () => {
  const app = await openPhone('../App.tsx', 'id:message-2', 1440, 900)
  await app.drag('id:message-2', { x: -150 })
  expect(app.shows('id:swipe-actions-2')).toBe(false)
  expect(app.shows('id:message-2')).toBe(true)
  expect(app.texts()).not.toContain('Message archived')
})

test('a left swipe on a bundle opens its Archive review and files nothing by itself', async () => {
  const app = await openPhone('../App.tsx', 'id:bundle-toggle-2026-12-07-3')
  await app.drag('id:bundle-toggle-2026-12-07-3', { x: -120 })
  await app.waitFor('id:triage-dialog')
  expect(app.texts()).not.toContain('Message archived')
  // The bundle stays in place.
  expect(app.shows('id:bundle-toggle-2026-12-07-3')).toBe(true)
})
