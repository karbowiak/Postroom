// Accessibility and keyboard checks: the spotlight's keys, names and states in the accessibility
// tree, focus rings, field labels, landmarks and toast timing. Synthetic fixture data only.
import { expect, test } from 'nsh/test'
import { openAt, selected } from './helpers'

// macOS moves the keyboard focus between pressables with Tab (iOS, the headless default, does not).
const openWide = (width: number, clock = false) =>
  openAt('./FixtureApp.tsx', 'id:message-2', { width, height: 900, platform: 'macos', clock, host: { params: { cards: false } } })

test('Escape closes the spotlight', async () => {
  const app = await openWide(1440)
  await app.keyboard.press('mod+k')
  await app.waitFor('id:spotlight')
  await app.type('id:search', 'workshop')
  await app.keyboard.press('escape')
  await app.waitFor('id:spotlight', { state: 'gone' })
})

test('Tab moves through the spotlight\'s controls instead of switching categories', async () => {
  const app = await openWide(1440)
  await app.keyboard.press('mod+k')
  await app.waitFor('id:spotlight')
  // From the query field: Close, then the categories. Tab itself switches nothing.
  await app.keyboard.press('tab')
  await app.keyboard.press('tab')
  await app.keyboard.press('tab')
  expect(selected(app, 'id:spotlight-scope-all')).toBe(true)
  // Return presses the focused category tab, not the highlighted quick action.
  await app.keyboard.press('enter')
  expect(selected(app, 'id:spotlight-scope-mail')).toBe(true)
  expect(app.shows('id:spotlight')).toBe(true)
  // Shift+Tab goes back to Close, which Return presses.
  await app.keyboard.press('shift+tab')
  await app.keyboard.press('shift+tab')
  await app.keyboard.press('enter')
  await app.waitFor('id:spotlight', { state: 'gone' })
})

test('the spotlight\'s tabs form a named tab list, and Ctrl+Tab steps through them', async () => {
  const app = await openWide(1440)
  await app.keyboard.press('mod+k')
  await app.waitFor('id:spotlight')
  const list = app.accessibility('role:tablist[Search in]')
  expect(list?.children.map(tab => tab.name)).toEqual(['All', 'Mail', 'Contacts', 'Calendar'])
  await app.keyboard.press('ctrl+tab')
  expect(selected(app, 'id:spotlight-scope-mail')).toBe(true)
  expect(app.accessibility('id:spotlight-close')?.role).toBe('button')
})

test('a classic row is named "Sender, Subject" and described by its state, time and tags', async () => {
  const app = await openWide(1440)
  const first = app.accessibility('id:message-1')
  expect(first?.label).toBe('Mara Ellis, Winter issue cover proofs')
  expect(first?.description).toBe('Unread · Flagged · Has attachments · 11:42 · Studio · Account Work')
  const read = app.accessibility('id:message-3')
  expect(read?.label).toBe('Theo Park, A new date for the workshop')
  expect(read?.description).toBe('09:06 · Studio · Account Work')
  // A screen reader user finds a row by what it says, as a sighted one does.
  expect(app.shows('role:button[Theo Park, A new date for the workshop]')).toBe(true)
})

test('swipe actions are offered to screen readers in the row\'s order', async () => {
  const { swipeAccessibilityActions, swipeActionNamed } = await import('../features/mail/swipe')
  expect(swipeAccessibilityActions(true).map(action => action.label)).toEqual(['Archive', 'Delete', 'Mark as read', 'Move to Junk'])
  expect(swipeAccessibilityActions(false).map(action => action.name)).toEqual(['archive', 'trash', 'unread', 'junk'])
  expect(swipeActionNamed('junk')).toBe('junk')
  expect(swipeActionNamed('activate')).toBe(undefined)
})

test('a toast waits while the pointer is over it, and ⌘Z runs its Undo', async () => {
  const app = await openWide(1440, true)
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  await app.press('id:action-archive')
  await app.waitFor('id:toast-action')
  await app.hover('id:toast')
  // Far past its eight seconds, it stays while the pointer rests on it.
  await app.wait(12000)
  expect(app.shows('id:toast-action')).toBe(true)
  await app.hover('id:message-1')
  await app.wait(8100)
  expect(app.shows('id:toast')).toBe(false)
  await app.press('id:message-3')
  await app.waitFor('text:theo@atlas.example')
  await app.press('id:action-archive')
  await app.waitFor('id:toast-action')
  await app.keyboard.press('mod+z')
  await app.waitFor('text:Undone')
})

test('F6 moves the focus between the mailboxes, the messages and the message', async () => {
  const app = await openWide(1440)
  const regions = (app.accessibility()?.children ?? []).flatMap(function walk(node): { role?: string | null; name: string }[] {
    return [node, ...node.children.flatMap(walk)]
  }).filter(node => node.role === 'region' || node.role === 'navigation').map(node => `${node.role}:${node.name}`)
  for (const landmark of ['navigation:Mailboxes', 'region:Messages', 'region:Message']) expect(regions).toContain(landmark)
  // Mailboxes first: Return opens the focused mailbox. After the Inbox, Tab reaches the button that
  // hides the folder list, then All mail.
  await app.keyboard.press('f6')
  await app.keyboard.press('tab')
  await app.keyboard.press('tab')
  await app.keyboard.press('enter')
  await app.waitUntil(() => selected(app, 'id:mailbox-all'))
  // The messages: Return opens the focused row.
  await app.keyboard.press('f6')
  await app.keyboard.press('enter')
  await app.waitFor('id:mail-toolbar')
  // The message: F6 lands on Reply.
  await app.keyboard.press('f6')
  await app.keyboard.press('enter')
  await app.waitFor('id:composer')
})

test('closing a dialog gives the focus back to what opened it', async () => {
  const app = await openWide(1440)
  await app.press('id:message-2')
  await app.waitFor('id:mail-toolbar')
  // F6 three times: the mailboxes, the messages, then Reply in the message.
  for (let i = 0; i < 3; i++) await app.keyboard.press('f6')
  await app.keyboard.press('enter')
  await app.waitFor('id:composer')
  await app.press('label:Close')
  await app.waitFor('id:composer', { state: 'gone' })
  // Return presses Reply again: the focus came back to it.
  await app.keyboard.press('enter')
  await app.waitFor('id:composer')
})

test('the month is a grid of rows whose arrows move the selected day', async () => {
  const app = await openAt('./FixtureApp.tsx', 'id:month-grid', { width: 1440, height: 900, platform: 'macos', host: { params: { initialPath: '/calendar', showRoute: true } } })
  const grid = app.accessibility('id:month-grid')!
  expect(grid.role).toBe('grid')
  expect(grid.name).toBe('December 2026')
  expect(grid.children.filter(child => child.role === 'row').length).toBe(7)
  await app.press('id:day-number-2026-12-09')
  expect(selected(app, 'id:day-number-2026-12-09')).toBe(true)
  // The selected day's date is the grid's one Tab stop: Tab on until an arrow moves the selection.
  let tabs = 0
  while (!selected(app, 'id:day-number-2026-12-10') && tabs++ < 120) {
    await app.keyboard.press('tab')
    await app.keyboard.press('right')
  }
  expect(selected(app, 'id:day-number-2026-12-10')).toBe(true)
  await app.keyboard.press('down')
  expect(selected(app, 'id:day-number-2026-12-17')).toBe(true)
  // The focus moved with the selection: the next arrow goes on from the new day.
  await app.keyboard.press('left')
  expect(selected(app, 'id:day-number-2026-12-16')).toBe(true)
  expect(app.accessibility('id:day-number-2026-12-16')?.label).toBe('Wednesday 16 December, 0 events')
})

test('a field is named by its label and described by its error', async () => {
  const app = await openWide(1440)
  await app.press('id:new-folder-1')
  await app.waitFor('id:folder-dialog')
  const field = () => app.accessibility('id:folder-name')!
  expect(field().label).toBe('Folder name')
  await app.press('id:folder-submit')
  await app.waitFor('text:Enter a folder name.')
  expect(field().description).toBe('Enter a folder name.')
  expect(app.shows('role:alert[Enter a folder name.]')).toBe(true)
  await app.press('label:Close')
  // The composer's subject is "Subject", not its placeholder; the body is "Message".
  await app.press('id:message-2')
  await app.waitFor('id:mail-toolbar')
  await app.press('id:action-reply')
  await app.waitFor('id:composer-subject')
  expect(app.accessibility('id:composer-subject')?.label).toBe('Subject')
  expect(app.accessibility('id:composer-body')?.label).toBe('Message')
})
