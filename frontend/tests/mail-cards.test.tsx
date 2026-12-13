import { expect, open, test } from 'nsh/test'
import { holding, openAt, readout } from './helpers'

async function openCards() {
  const app = await openAt('./MailCardsProbe.tsx', 'id:cards-inbox')
  await app.waitFor('id:day-2026-12-07')
  return app
}

test('shows the Inbox as day sections with bundles', async () => {
  const app = await openCards()
  await app.waitFor('id:day-2026-12-06')
  expect(app.texts()).toContain('TODAY')
  expect(app.texts()).toContain('YESTERDAY')
  expect(app.texts()).toContain('7 messages, 5 unread')
  // Orders on Monday: three members, two unread.
  await app.waitFor('id:bundle-toggle-2026-12-07-3')
  expect(app.texts()).toContain('2 new')
  expect(app.shows('id:message-2')).toBe(true)
  expect(app.shows('id:message-103')).toBe(false)
  expect(readout(app, 'summary')).toBe('19 messages on 4 days, 8 unread')
})

test('expands a bundle in place and opens a member in the reader', async () => {
  const app = await openCards()
  await app.press('id:bundle-toggle-2026-12-07-3')
  await app.waitFor('id:message-103')
  expect(app.shows('id:message-104')).toBe(true)
  await app.press('id:message-103')
  await app.waitFor('text:orders@kettle.example')
  expect(readout(app, 'reader')).toBe('103')
  await app.press('id:bundle-toggle-2026-12-07-3')
  await app.waitUntil(() => !app.shows('id:message-104'))
})

test('opens a card in the reader', async () => {
  const app = await openCards()
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  expect(readout(app, 'reader')).toBe('2')
})

test('selects cards from the avatar and the selection circle', async () => {
  const app = await openCards()
  await app.press('id:select-102')
  await app.waitUntil(() => readout(app, 'selected') === '102')
  await app.press('id:select-2')
  await app.waitUntil(() => readout(app, 'selected') === '102,2')
  await app.press('id:select-102')
  await app.waitUntil(() => readout(app, 'selected') === '2')
  expect(readout(app, 'reader')).toBe('')
})

test('Mod-click toggles a card and Shift-click selects a range, as the classic rows do', async () => {
  const app = await openAt('./MailCardsProbe.tsx', 'id:message-2', { platform: 'macos' })
  if (!await holding(app, 'meta')) return
  await app.press('id:message-2')
  await app.keyboard.up('meta')
  await app.waitFor('text:1 selected')
  expect(readout(app, 'reader')).toBe('')
  await app.keyboard.down('shift')
  await app.press('label:Oskar Lund, Dinner on Thursday?')
  await app.keyboard.up('shift')
  await app.waitUntil(() => (readout(app, 'selected') ?? '').split(',').length >= 3)
  expect((readout(app, 'selected') ?? '').split(',')).toContain('2')
  expect(readout(app, 'reader')).toBe('')
})

test('loads older days with the next cursor', async () => {
  const app = await openCards()
  for (let i = 0; i < 8 && !app.shows('id:day-2025-12-18'); i++) {
    await app.scroll('id:cards-list', 1500)
    await app.waitFor('id:cards-loading-more', { state: 'gone' })
  }
  await app.waitFor('id:day-2025-12-18')
  expect(app.texts()).toContain('MON 30 NOV')
  expect(app.texts()).toContain('THU 18 DEC 2025')
  expect(readout(app, 'summary')).toBe('29 messages on 9 days, 9 unread')
})

test('the Inbox is always the date list, plain mail and highlights together', async () => {
  const app = await openCards()
  expect(app.shows('id:view-switch')).toBe(false)
  expect(app.shows('id:message-list')).toBe(false)
  // A parcel's highlight and plain mail share Today.
  expect(app.texts()).toContain('Out for delivery')
  expect(app.texts()).toContain('Winter issue cover proofs')
})

test('marks a day done after reviewing Archive, then undoes it', async () => {
  const app = await openCards()
  await app.waitFor('id:mark-done-2026-12-06')
  await app.press('id:mark-done-2026-12-06')
  await app.waitFor('id:triage-confirm')
  // June's flagged message stays in the Inbox.
  expect(app.texts()).toContain('Archive 5 unstarred messages from Yesterday')
  expect(app.texts()).toContain('1 flagged message stays in the Inbox')
  await app.press('id:triage-confirm')
  await app.waitFor('text:5 archived')
  await app.press('id:triage-close')
  await app.waitFor('text:1 message')
  expect(app.shows('id:message-105')).toBe(false)
  await app.press('label:Undo')
  await app.waitFor('text:6 messages, 2 unread')
  await app.waitFor('id:message-105')
})

test('moves through the cards with j and k', async () => {
  const app = await open('../App.tsx', { width: 1440, height: 900 })
  await app.setViewport(1440, 900)
  await app.waitFor('id:cards-inbox')
  await app.keyboard.press('j')
  await app.waitFor('id:reader')
  const first = app.texts().find(text => text.includes('@'))
  await app.keyboard.press('j')
  await app.waitUntil(() => app.texts().find(text => text.includes('@')) !== first)
  await app.keyboard.press('k')
  await app.waitUntil(() => app.texts().find(text => text.includes('@')) === first)
})

test('changing the tab while scrolled does not reuse the old tab\'s page cursor', async () => {
  const app = await openAt('../App.tsx', 'id:cards-inbox', { height: 1700 })
  await app.press('text:Unread')
  await app.waitFor('id:cards-loading-more', { state: 'gone' })
  await app.press('text:Attachments')
  await app.waitFor('id:cards-list')
  await app.waitFor('id:cards-loading-more', { state: 'gone' })
  expect(app.texts()).not.toContain('Could not load older mail')
})

test('hovering a card turns its avatar into the selection circle', async () => {
  const app = await openAt('../App.tsx', 'id:message-2', { platform: 'macos' })
  // Northline Rail's card shows its initials until the pointer rests on it.
  expect(app.texts()).toContain('NR')
  await app.hover('id:message-2')
  await app.waitUntil(() => !app.texts().includes('NR'))
  await app.press('id:select-2')
  await app.waitFor('text:1 selected')
})

test('select-menu presets work in cards view, filing advances, and acting on another card does not borrow the open subject', async () => {
  const app = await openAt('./MailCardsProbe.tsx', 'id:message-2', { width: 1440, height: 900, platform: 'macos' })
  await app.waitFor('id:day-2026-12-07')
  // Preset selection works on the visible cards rows.
  await app.press('id:select-menu')
  await app.waitFor('id:select-menu-item-unread')
  await app.press('id:select-menu-item-unread')
  await app.waitUntil(() => (readout(app, 'selected') ?? '').split(',').includes('2'))
  await app.press('id:select-menu')
  await app.waitFor('id:select-menu-item-none')
  await app.press('id:select-menu-item-none')
  await app.waitUntil(() => readout(app, 'selected') === '')

  // Open Northline Rail (2), then archive card 102 via context menu: the toast must not claim message 2's subject.
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  const openSubject = app.texts().find(t => t.includes('Seat confirmation') || t.includes('Night train') || t.includes('Northline'))
  await app.rightClick('id:message-102')
  await app.waitFor('id:message-actions-102-item-archive')
  await app.press('id:message-actions-102-item-archive')
  await app.waitFor('text:Message archived')
  expect(app.texts().some(t => t.includes('Seat confirmation') && t.includes('Inbox → Archive'))).toBe(false)

  // Filing the currently open card advances the reader to a neighbour card.
  expect(readout(app, 'reader')).toBe('2')
  await app.press('id:action-archive')
  await app.waitUntil(() => readout(app, 'reader') !== '2' && readout(app, 'reader') !== '')
  void openSubject
})
