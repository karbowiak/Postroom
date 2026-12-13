import { expect, test } from 'nsh/test'
import { fromAccountMenu, openAt } from './helpers'
import type { App } from './helpers'

// tests/BootProbe.tsx lists every request the fixture backend answered.
const requests = (app: App) => (app.texts().find(t => t.includes('GET /')) ?? '').split('\n').filter(Boolean)
const matching = (app: App, part: string) => requests(app).filter(line => line.includes(part))

async function openBoot() {
  const app = await openAt('./BootProbe.tsx', 'id:cards-list', { width: 1180, height: 760 })
  await app.wait(300)
  return app
}

test('boot loads the Inbox and what the bars need, not every page', async () => {
  const app = await openBoot()
  // Was 33 before the pages' queries waited for their pages.
  expect(requests(app).length <= 19).toBe(true)
  for (const page of ['/api/contacts?', '/api/events', '/api/calendars', '/api/queue', '/api/mcp/access', '/api/mcp/token', '/api/actions', '/api/ai/usage']) {
    expect(matching(app, page)).toEqual([])
  }
  // The account menu's card: the user's addresses looked up once each until one matches, then that card.
  expect(matching(app, 'GET /api/contacts/lookup').length).toBe(2)
  expect(matching(app, 'GET /api/contacts/107').length).toBe(1)
  // The cards cover the Inbox: no classic page loads behind them.
  expect(matching(app, 'GET /api/messages?folder=INBOX')).toEqual([])
  expect(matching(app, 'GET /api/inbox?').length).toBe(1)
  // Global pieces: the status bar (with the Drafts and Outbox counts), the sidebar's folders and tags.
  for (const global of ['GET /api/status', 'GET /api/folders', 'GET /api/tags/summary']) {
    expect(matching(app, global).length).toBe(1)
  }
  // The sidebar counts Drafts and Outbox from the status, not from the drafts list.
  expect(matching(app, 'GET /api/drafts')).toEqual([])
  expect(matching(app, 'GET /api/mail-queue')).toEqual([])
})

test('a page loads its queries when it opens', async () => {
  const app = await openBoot()
  await app.press('id:nav-contacts')
  await app.waitFor('text:All contacts')
  expect(matching(app, 'GET /api/contacts?limit=200').length).toBe(1)
  expect(matching(app, 'GET /api/events').length).toBe(0)
  await app.press('id:nav-calendar')
  await app.waitFor('id:calendar-sidebar')
  await app.wait(200)
  expect(matching(app, 'GET /api/calendars').length).toBe(1)
})

test('typing a search letter by letter searches mail by meaning once, when typing pauses', async () => {
  const app = await openBoot()
  await app.press('id:search-trigger')
  await app.waitFor('id:search')
  for (const letter of 'anthropic bills') {
    await app.type('id:search', letter)
    await app.wait(40)
  }
  await app.wait(600)
  const searches = matching(app, 'GET /api/messages?').filter(line => line.includes('mode=hybrid'))
  expect(searches.length).toBe(1)
  expect(searches[0]!.includes('anthropic')).toBe(true)
})

test('Mail and Activity share one review count', async () => {
  const app = await openBoot()
  expect(matching(app, 'review=true').length).toBe(1)
  await fromAccountMenu(app, 'activity')
  await app.waitFor('id:tile-review')
  // Still fresh from Mail: the same cache entry, no second request.
  expect(matching(app, 'review=true').length).toBe(1)
})
