import { expect, open, test } from 'nsh/test'
import { fromAccountMenu } from './helpers'

type App = Awaited<ReturnType<typeof open>>

/** Back as the host does it: ⌘[ on the desktops, the browser's own Back in a web run (only a web run has a browser forward). */
async function back(app: App) {
  const inBrowser = await app.forward().then(() => true, () => false)
  await (inBrowser ? app.back() : app.keyboard.press('mod+['))
}

/** The card ids the cards Inbox seeds, in order (fixtures/mailCards.ts starts at 101). */
const cardIds = Array.from({ length: 30 }, (_, i) => 'message-' + (101 + i))
/** A card in the list's viewport and where it sits, to compare after coming back. */
function anchor(app: App) {
  const pane = app.layout('id:cards-list')!
  for (const id of cardIds) {
    const at = app.layout('id:' + id)
    // Relative to the list: the phone's bar may be hidden or shown, which moves the whole list.
    if (at && at.y > pane.y + 40 && at.y < pane.y + pane.height - 80) return { id, y: Math.round(at.y - pane.y) }
  }
  return null
}

/** Where a card sits from the top of the list, or far away when it is not laid out. */
const relativeY = (app: App, id: string) => {
  const at = app.layout('id:' + id)
  const pane = app.layout('id:cards-list')
  return at && pane ? at.y - pane.y : -999
}

test('the Inbox comes back where it was after another page and Back', async () => {
  const app = await open('../App.tsx', { width: 1440, height: 900, platform: 'macos' })
  await app.setViewport(1440, 900)
  await app.waitFor('id:cards-list')
  await app.scroll('id:cards-list', 900)
  // The position settles before it is kept.
  await app.wait(400)
  const before = anchor(app)
  expect(before).not.toBe(null)

  await app.press('id:nav-calendar')
  await app.waitFor('id:calendar-page')
  await back(app)
  await app.waitFor('id:cards-list')
  await app.waitUntil(() => Math.abs(relativeY(app, before!.id) - before!.y) <= 24)
})

test('a phone returns to the list where it was after reading a message', async () => {
  const app = await open('../App.tsx', { width: 390, height: 844 })
  await app.setViewport(390, 844)
  await app.waitFor('id:cards-list')
  await app.scroll('id:cards-list', 700)
  await app.wait(400)
  const before = anchor(app)
  expect(before).not.toBe(null)
  await app.press('id:' + before!.id)
  await app.waitFor('id:reader')
  await app.press('id:phone-back')
  await app.waitFor('id:cards-list')
  await app.waitUntil(() => Math.abs(relativeY(app, before!.id) - before!.y) <= 24)
})

test('a settings section comes back where it was', async () => {
  const app = await open('../App.tsx', { width: 1440, height: 700, platform: 'macos' })
  await app.setViewport(1440, 700)
  await fromAccountMenu(app, 'settings')
  await app.waitFor('id:settings-scroll')
  await app.press('id:settings-nav-appearance')
  await app.waitFor('id:settings-scroll')
  await app.scroll('id:settings-scroll', 500)
  const pane = () => app.layout('id:settings-pane')!.y
  const marker = () => app.layout('text:Interface size')?.y
  await app.waitUntil(() => marker() !== undefined)
  const y = marker()!
  await app.press('id:nav-mail')
  await app.waitFor('id:cards-list')
  // Back returns to Appearance (the top bar's Settings opens the first section).
  await back(app)
  await app.waitFor('id:settings-scroll')
  await app.waitUntil(() => Math.abs((marker() ?? -999) - y) <= 24)
  expect(pane()).toBeGreaterThanOrEqual(0)
})
