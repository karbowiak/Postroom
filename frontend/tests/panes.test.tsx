import { expect, test } from 'nsh/test'
import { openAt } from './helpers'
import type { App } from './helpers'

async function openWide(storage?: Record<string, string>) {
  const app = await openAt('../App.tsx', 'id:message-list-pane', { storage })
  await app.waitFor('id:mailboxes')
  return app
}
const width = (app: App, id: string) => Math.round(app.layout('id:' + id)?.width ?? 0)

test('drags the folder list and the message list wider and narrower', async () => {
  const app = await openWide()
  expect(width(app, 'mailboxes')).toBe(236)
  await app.drag('id:resize-sidebar', { x: 60, y: 0 })
  await app.waitUntil(() => width(app, 'mailboxes') === 296)
  const list = width(app, 'message-list-pane')
  await app.drag('id:resize-list', { x: 100, y: 0 })
  await app.waitUntil(() => width(app, 'message-list-pane') === list + 100)
  // Widths stay within the reference's limits.
  await app.drag('id:resize-list', { x: -600, y: 0 })
  await app.waitUntil(() => width(app, 'message-list-pane') <= list - 70)
  expect(app.accessibility('id:resize-list')?.label).toBe('Resize the message list')
})

test('keeps the widths on this device and restores defaults on double-click', async () => {
  const app = await openWide()
  await app.drag('id:resize-sidebar', { x: -40, y: 0 })
  await app.waitUntil(() => width(app, 'mailboxes') === 196)
  await app.waitUntil(() => (app.storage()['postroom.panes'] ?? '').includes('"sidebar":196'), { timeout: 2000 })
  const saved = app.storage()
  const again = await openWide(saved)
  await again.waitUntil(() => width(again, 'mailboxes') === 196)
  await again.press('id:resize-sidebar')
  await again.press('id:resize-sidebar')
  await again.waitUntil(() => width(again, 'mailboxes') === 236)
})

test('folds the folder list to the mailbox rail beside the Inbox, and keeps it folded on this device', async () => {
  const app = await openWide()
  await app.press('id:sidebar-collapse')
  await app.waitFor('id:mailbox-rail')
  expect(app.shows('id:mailboxes')).toBe(false)
  await app.press('id:rail-inbox')
  await app.waitUntil(() => (app.storage()['postroom.panes'] ?? '').includes('"collapsed":true'), { timeout: 2000 })
  const again = await openAt('../App.tsx', 'id:mailbox-rail', { storage: app.storage() })
  await again.press('id:sidebar-expand')
  await again.waitFor('id:mailboxes')
  expect(again.shows('id:mailbox-rail')).toBe(false)
})
