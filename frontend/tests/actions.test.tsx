import { expect, test } from 'nsh/test'
import { openAt } from './helpers'
import type { App } from './helpers'

// Headless, a right click needs a desktop platform (headless phones are touch only).
const openRows = (entry: string, ready: string, width = 1440, height = 900, params?: Record<string, unknown>) =>
  openAt(entry, ready, { width, height, platform: width < 700 ? undefined : 'macos', ...(params ? { host: { params } } : {}) })
const toast = (app: App, title: string) => app.waitFor('text:' + title)

test('right-clicking a message offers its actions at the pointer', async () => {
  const app = await openRows('../App.tsx', 'id:message-2')
  await app.rightClick('id:message-2')
  await app.waitFor('id:message-actions-2-item-reply')
  for (const label of ['Open', 'Reply', 'Reply all', 'Forward', 'Mark read', 'Flag', 'Archive', 'Delete']) expect(app.texts()).toContain(label)
  await app.press('id:message-actions-2-item-flag')
  await toast(app, 'Message flagged')
})

test('a message in a selection acts on the whole selection', async () => {
  const app = await openRows('../App.tsx', 'id:message-2')
  await app.press('id:select-2')
  await app.waitFor('id:select-102')
  await app.press('id:select-102')
  await app.rightClick('id:message-2')
  await app.waitFor('id:message-actions-2-item-archive')
  expect(app.texts()).toContain('Archive 2 messages')
  expect(app.shows('id:message-actions-2-item-reply')).toBe(false)
  await app.press('id:message-actions-2-item-archive')
  await toast(app, '2 messages archived')
})

test('a selection\'s menu offers the read and flag actions of all its messages, not only the one pressed', async () => {
  const app = await openRows('./FixtureApp.tsx', 'id:message-1', 1440, 900, { cards: false, initialPath: '/mail/all' })
  // Message 1 is unread and flagged; 3 is read and not flagged.
  await app.hover('id:message-1')
  await app.press('id:select-1')
  await app.press('id:select-3')
  await app.rightClick('id:message-1')
  await app.waitFor('id:message-actions-1-item-archive')
  for (const item of ['read', 'unread', 'flag', 'unflag']) expect(app.shows(`id:message-actions-1-item-${item}`)).toBe(true)
  await app.press('id:message-actions-1-item-unread')
  await app.waitUntil(() => app.texts().some(text => /marked as unread/i.test(text)))
})

test('on a phone the selection bar offers Mark as unread once every selected message is read', async () => {
  const app = await openRows('./FixtureApp.tsx', 'id:message-3', 390, 844, { initialPath: '/mail/all' })
  await app.longPress('id:message-3')
  await app.press('id:message-4')
  await app.waitFor('text:2 selected')
  expect(app.shows('id:bulk-unread')).toBe(true)
  expect(app.shows('id:bulk-read')).toBe(false)
  await app.press('id:bulk-more')
  await app.waitFor('id:bulk-more-item-junk')
  expect(app.shows('id:bulk-more-item-read')).toBe(false)
  expect(app.shows('id:bulk-more-item-unread')).toBe(false)
  await app.back()
  await app.waitFor('id:bulk-more-item-junk', { state: 'gone' })
  // With an unread one too, the bar marks them read, and More offers Mark as unread.
  await app.press('id:message-1')
  await app.waitFor('text:3 selected')
  expect(app.shows('id:bulk-read')).toBe(true)
  await app.press('id:bulk-more')
  await app.waitFor('id:bulk-more-item-unread')
  await app.press('id:bulk-more-item-unread')
  await app.waitUntil(() => app.texts().some(text => /marked as unread/i.test(text)))
  await app.waitFor('id:bulk-read')
})

test('a folder and a bundle have right-click menus', async () => {
  const app = await openRows('../App.tsx', 'id:message-2')
  await app.rightClick('id:mailbox-1:Projects')
  await app.waitFor('id:folder-actions-1:Projects-item-rename')
  await app.press('id:folder-actions-1:Projects-item-rename')
  await app.waitFor('text:Rename folder')
  // Escape closes the dialog (the app's own Escape shortcut lets it through).
  await app.keyboard.press('escape')
  await app.waitFor('text:Rename folder', { state: 'gone' })
  expect(app.shows('id:message-2')).toBe(true)
  await app.rightClick('text:Studio >> nth=0')
  await app.waitFor('text:View all with this tag')
})

test('deleting an event from its right-click menu asks first', async () => {
  const app = await openRows('./FixtureApp.tsx', 'id:chip-103:2026-12-07T09:00:00Z-2026-12-07', 1440, 900, { initialPath: '/calendar' })
  await app.rightClick('id:chip-103:2026-12-07T09:00:00Z-2026-12-07')
  await app.waitFor('text:Edit…')
  await app.press('label:Delete')
  await app.waitFor('id:action-confirm')
  await app.press('id:action-confirm-run')
  await toast(app, 'Event deleted')
  await app.waitFor('id:chip-103:2026-12-07T09:00:00Z-2026-12-07', { state: 'gone' })
})

test('a contact\'s right-click menu edits and deletes it', async () => {
  const app = await openRows('./FixtureApp.tsx', 'id:contact-101', 1440, 900, { initialPath: '/contacts' })
  await app.rightClick('id:contact-101')
  await app.waitFor('id:contact-actions-101-item-delete')
  await app.press('id:contact-actions-101-item-delete')
  await app.waitFor('id:action-confirm')
  await app.press('id:action-confirm-run')
  await toast(app, 'Contact deleted')
  await app.waitFor('id:contact-101', { state: 'gone' })
})

test('on a phone a long press selects a message instead of opening a menu', async () => {
  const app = await openRows('../App.tsx', 'id:message-2', 390, 844)
  await app.longPress('id:message-2')
  await app.waitFor('text:1 selected')
  expect(app.count('id:message-actions-2-sheet-item-reply')).toBe(0)
  expect(app.shows('id:reader')).toBe(false)
  // While selecting, a tap selects another message instead of opening it.
  await app.press('id:message-102')
  await app.waitFor('text:2 selected')
  expect(app.shows('id:reader')).toBe(false)
})

test('on a phone the selection bar fits the screen, with the rest of its actions under More', async () => {
  for (const width of [320, 390]) {
    const app = await openRows('../App.tsx', 'id:message-2', width, 760)
    await app.longPress('id:message-2')
    await app.waitFor('id:bulk-bar')
    for (const id of ['clear-selection', 'bulk-archive', 'bulk-trash', 'bulk-move', 'bulk-read', 'bulk-more']) {
      const box = app.layout('id:' + id)
      expect(box).not.toBeNull()
      expect(box!.x).toBeGreaterThanOrEqual(0)
      expect(box!.x + box!.width).toBeLessThanOrEqual(width)
      expect(box!.clipped).toBe(false)
    }
  }
  const app = await openRows('../App.tsx', 'id:message-2', 390, 844)
  await app.longPress('id:message-2')
  await app.press('id:bulk-more')
  await app.waitFor('id:bulk-more-item-junk')
  await app.press('id:bulk-more-item-open')
  await app.waitFor('id:reader')
  expect(app.shows('id:bulk-bar')).toBe(false)
})

test('on a phone menus slide up as sheets', async () => {
  const app = await openRows('../App.tsx', 'id:message-2', 390, 844)
  // The bundle's … button opens its actions as a sheet.
  await app.press('label:Studio bundle actions')
  await app.waitFor('text:View all with this tag')
  await app.press('text:View all with this tag')
  await app.waitUntil(() => app.texts().includes('Studio'))

  // A long press on a contact opens its sheet.
  const contacts = await openRows('./FixtureApp.tsx', 'id:contact-101', 390, 844, { initialPath: '/contacts' })
  await contacts.longPress('id:contact-101')
  await contacts.waitFor('id:contact-actions-101-sheet-item-edit')
  await contacts.press('id:contact-actions-101-sheet-item-edit')
  await contacts.waitFor('id:contact-dialog')
})

test('on a phone the drawer holds the pages and the mailboxes', async () => {
  const app = await openRows('../App.tsx', 'id:message-2', 390, 844)
  expect(app.texts()).toContain('Inbox')
  expect(app.shows('id:nav-settings')).toBe(false)
  await app.press('id:drawer-open')
  await app.waitFor('id:drawer')
  await app.press('id:mailbox-all')
  await app.waitFor('id:drawer', { state: 'gone' })
  await app.waitFor('id:page-title')
  expect(app.texts()).toContain('All mail')
  await app.press('id:drawer-open')
  await app.press('id:drawer-settings')
  await app.waitFor('id:settings-page')
})

test('on a phone a swipe from the left edge pulls the drawer open', async () => {
  const app = await openRows('../App.tsx', 'id:message-2', 390, 844)
  // A finger down 6pt from the edge, then right across the list. nsh drives fingers headless only,
  // so on a real host (--target) the test ends here.
  const swipe = app.touch([{ id: 1, actions: [
    { type: 'down', target: 'id:mail-page', position: { x: 6, y: 300 } },
    { type: 'move', position: { x: 40, y: 302 } }, { type: 'move', position: { x: 120, y: 304 } },
    { type: 'move', position: { x: 200, y: 305 } }, { type: 'up' },
  ] }])
  if (await swipe.then(() => false, (error: Error) => /headless only/.test(error.message) ? true : Promise.reject(error))) return
  await app.waitFor('id:drawer-close')
  await app.waitFor('id:drawer-settings')
})

test('on a phone the top bar and the list\'s tool row stay put while the list scrolls', async () => {
  const app = await openRows('../App.tsx', 'id:message-2', 390, 844)
  const header = app.layout('id:list-header')!
  const list = app.layout('id:cards-list')!
  expect(header.y).toBeGreaterThanOrEqual(48)
  const before = app.layout('id:message-2')!.y
  await app.scroll('id:cards-list', 600)
  await app.waitUntil(() => app.layout('id:message-2') === null || app.layout('id:message-2')!.y < before - 100)
  // Resizing the list under the finger made the scroll judder: neither moves, so the list keeps its size.
  expect(app.layout('id:list-header')).toMatchObject({ y: header.y, height: header.height })
  expect(app.layout('id:cards-list')).toMatchObject({ y: list.y, height: list.height })
})

test('dragging a card onto Archive in the sidebar archives it', async () => {
  const app = await openRows('../App.tsx', 'id:message-2')
  const from = app.layout('id:message-2')!
  const to = app.layout('id:drop-archive')!
  await app.drag('id:message-2', { x: (to.x + to.width / 2) - (from.x + from.width / 2), y: (to.y + to.height / 2) - (from.y + from.height / 2) })
  await app.waitFor('id:message-2', { state: 'gone' })
  // A drag is not a press: nothing opened in the reader.
  expect(app.texts()).toContain('Select a message')
  expect(app.shows('id:drag-label')).toBe(false)
})

test('an event\'s right-click menu moves it to another calendar and duplicates it', async () => {
  const app = await openRows('./FixtureApp.tsx', 'id:chip-104:2026-12-08T16:00:00Z-2026-12-08', 1440, 900, { initialPath: '/calendar' })
  const chip = 'id:chip-104:2026-12-08T16:00:00Z-2026-12-08'
  const menu = 'event-actions-104:2026-12-08T16:00:00Z'
  await app.rightClick(chip)
  await app.waitFor(`id:${menu}-item-duplicate`)
  for (const label of ['Move to', 'Duplicate', 'Copy title', 'Copy location']) expect(app.texts()).toContain(label)
  await app.press(`id:${menu}-item-duplicate`)
  await app.waitFor('text:Event created')
  await app.waitFor('text:Climbing (copy)')

  await app.rightClick(chip)
  await app.press(`id:${menu}-item-move`)
  await app.waitFor(`id:${menu}-item-move:3`)
  // Every other writable calendar is offered, the event's own is not.
  expect(app.shows(`id:${menu}-item-move:2`)).toBe(true)
  expect(app.shows(`id:${menu}-item-move:1`)).toBe(false)
  await app.press(`id:${menu}-item-move:3`)
  await app.waitFor('text:Moved to Work')
})

test('an empty day\'s right-click menu starts an event or an all-day event there', async () => {
  const app = await openRows('./FixtureApp.tsx', 'id:day-2026-12-10', 1440, 900, { initialPath: '/calendar' })
  await app.rightClick('id:day-2026-12-10')
  await app.waitFor('id:day-actions-2026-12-10-item-new-all-day')
  for (const label of ['New event', 'New all-day event', 'Show agenda', 'Go to today']) expect(app.texts()).toContain(label)
  await app.press('id:day-actions-2026-12-10-item-new-all-day')
  await app.waitFor('id:event-dialog')
})

test('a contact\'s right-click menu moves it to another address book', async () => {
  const app = await openRows('./FixtureApp.tsx', 'id:contact-101', 1440, 900, { initialPath: '/contacts' })
  await app.rightClick('id:contact-101')
  await app.press('id:contact-actions-101-item-move')
  await app.waitFor('id:contact-actions-101-item-move:5')
  await app.press('id:contact-actions-101-item-move:5')
  await app.waitFor('text:Contact updated')
  await app.rightClick('id:contact-101')
  // Now in Family, the menu offers the other book.
  await app.press('id:contact-actions-101-item-move')
  await app.waitFor('id:contact-actions-101-item-move:4')
})
