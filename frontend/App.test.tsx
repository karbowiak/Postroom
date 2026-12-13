import { expect, open, test } from 'nsh/test'

// A desktop <Window> keeps its own size on --target runs, so set the viewport too.
async function openAt(width: number, height = 760) {
  const app = await open('./tests/FixtureApp.tsx', { width, height, host: { params: { cards: false } } })
  await app.setViewport(width, height)
  return app
}

test('switches workspace views and filters sample mail', async () => {
  const app = await openAt(1180)
  for (const page of ['calendar', 'contacts']) {
    await app.press('id:nav-' + page)
    await app.waitFor('id:' + page + '-page')
  }
  // The others are in the account menu.
  for (const page of ['mcp', 'activity', 'settings']) {
    await app.press('id:account-menu')
    await app.press('id:account-menu-item-' + page)
    await app.waitFor('id:' + page + '-page')
  }
  await app.press('id:nav-mail')
  await app.waitFor('text:5 messages on 3 days, 2 unread')
  await app.press('label:Starred')
  expect(app.shows('id:message-4')).toBe(true)
  expect(app.shows('id:message-2')).toBe(false)
  await app.press('label:All')
  await app.press('id:search-trigger')
  await app.type('id:search', 'northline')
  await app.waitFor('id:spotlight-mail-2')
  await app.press('text:View all')
  await app.waitFor('text:1 message, 1 unread')
  expect(app.texts()).toContain('Search results')
  await app.press('id:clear-search')
  await app.press('id:mailbox-archive')
  await app.waitFor('id:message-6')
  expect(app.texts()).toContain('Autumn issue handoff')
  await app.press('id:mailbox-2:inbox')
  await app.waitFor('text:Inbox · Work')
  expect(app.shows('id:message-1')).toBe(true)
  expect(app.shows('id:message-2')).toBe(false)
})

test('shows AI tag suggestions with their confidence', async () => {
  const app = await openAt(1180)
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  expect(app.shows('id:tag-Travel')).toBe(true)
  expect(app.texts()).toContain('71%')
})

test('opens a message and returns to the list on a narrow screen', async () => {
  const app = await openAt(390)
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  expect(app.shows('id:cards-list')).toBe(false)
  // The phone's top bar trades ☰ for Back while a message is open.
  expect(app.shows('id:drawer-open')).toBe(false)
  await app.press('id:phone-back')
  await app.waitFor('id:cards-list')
  expect(app.shows('id:drawer-open')).toBe(true)
})

test('switches between one and two panes when the window resizes', async () => {
  const app = await openAt(1180)
  expect(app.shows('id:reader')).toBe(true)
  expect(app.shows('id:mailboxes')).toBe(true)
  await app.setViewport(900, 760)
  expect(app.shows('id:mailboxes')).toBe(false)
  expect(app.shows('id:reader')).toBe(true)
  await app.setViewport(390, 760)
  expect(app.shows('id:reader')).toBe(false)
  await app.waitFor('id:phone-search')
  await app.press('id:message-3')
  await app.waitFor('text:theo@atlas.example')
  expect(app.shows('id:cards-list')).toBe(false)
  await app.setViewport(900, 760)
  // The bar rebuilds when the width leaves the phone's.
  await app.waitFor('id:search-trigger')
  expect(app.texts()).toContain('theo@atlas.example')
})

test('moves through messages and views with the keyboard', async () => {
  const app = await openAt(1180)
  await app.waitFor('id:message-1')
  await app.keyboard.press('j')
  await app.waitFor('text:mara@atlas.example')
  await app.keyboard.press('j')
  await app.waitFor('text:tickets@northline.example')
  await app.keyboard.press('j')
  await app.keyboard.press('k')
  await app.waitFor('text:tickets@northline.example')
  await app.keyboard.press('g')
  await app.keyboard.press('a')
  await app.waitFor('text:All mail')
  await app.keyboard.press('g')
  await app.keyboard.press('c')
  await app.waitFor('id:calendar-page')
  await app.keyboard.press('g')
  await app.keyboard.press('i')
  await app.waitFor('text:5 messages on 3 days, 2 unread')
  await app.keyboard.press('/')
  await app.keyboard.press('j')
  expect(app.value('id:search')).toBe('j')
})

test('focuses search with mod+k', async () => {
  const app = await openAt(1180)
  await app.keyboard.press('mod+k')
  await app.keyboard.press('j')
  expect(app.value('id:search')).toBe('j')
})

test('closes the compact reader with Escape', async () => {
  const app = await openAt(390)
  await app.press('id:message-1')
  await app.waitFor('text:mara@atlas.example')
  expect(app.shows('id:cards-list')).toBe(false)
  await app.keyboard.press('escape')
  await app.waitFor('id:cards-list')
})

test('shows an HTML body without scripts, blocks remote images and opens links outside the app', async () => {
  const app = await openAt(1180)
  await app.press('id:message-2')
  await app.waitFor('id:message-html')
  expect(app.texts()).toContain('Your seat is reserved')
  expect(app.texts().some(t => t.includes('unsafe') || t.includes('color: red'))).toBe(false)
  await app.press('text:Manage your booking')
  await app.waitUntil(() => app.openedUrls().includes('https://northline.example/manage'))
  // The seed always allows this sender (Settings → Mail rendering); blocking it puts the placeholder back.
  await app.press('id:remote-block')
  await app.waitFor('text:Image not loaded: Northline banner')
})

test('keeps the plain-text reader for messages without HTML', async () => {
  const app = await openAt(1180)
  await app.waitFor('text:Select a message')
  await app.press('id:message-1')
  await app.waitFor('id:message-text')
  expect(app.shows('id:message-html')).toBe(false)
})

test('follows the system appearance with the theme palette', async () => {
  const app = await openAt(1180)
  await app.setColorScheme('light')
  expect(app.viewStyle('id:reader')?.backgroundColor).toBe('#ffffffff')
  await app.setColorScheme('dark')
  const dark = app.viewStyle('id:reader')?.backgroundColor
  expect(typeof dark === 'string' && dark !== '#ffffffff').toBe(true)
})

test('mounts the shell and handles navigation keys on the current host', async () => {
  const app = await openAt(1180)
  await app.waitFor('text:Winter issue cover proofs')
  await app.keyboard.press('j')
  await app.waitFor('text:mara@atlas.example')
})

test('between phone and desktop widths a folder rail switches mailboxes', async () => {
  const app = await openAt(1000)
  await app.waitFor('id:mailbox-rail')
  expect(app.shows('id:mailboxes')).toBe(false)
  await app.press('id:rail-all')
  await app.waitFor('text:All mail')
  await app.press('id:rail-folders')
  await app.waitFor('id:drawer')
  await app.setViewport(740, 760)
  await app.waitFor('id:mailbox-rail', { state: 'gone' })
})
