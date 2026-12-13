import { expect, open, test } from 'nsh/test'
import { openAt } from './helpers'

const openLarge = () => openAt('./LargeMailbox.tsx', 'id:message-10000', { width: 1180, height: 760 })

const rows = (texts: string[]) => texts.filter(t => t.includes('Generated preview line '))

// The Inbox is a date list; All mail is the classic list, which loads pages and mounts only what shows.
test('renders only the visible part of a 5,000-message mailbox', async () => {
  const app = await openLarge()
  await app.press('id:mailbox-all')
  await app.waitFor('text:5,000 messages, 1,667 unread')
  const mounted = rows(app.texts()).length
  expect(mounted > 0 && mounted < 100).toBe(true)
  await app.scroll('id:message-list', 3000)
  expect(rows(app.texts()).some(t => t.endsWith('Generated preview line for message 1.'))).toBe(false)
})

test('scrolls the selection into view from the keyboard', async () => {
  const app = await openLarge()
  // Nothing is open at first: the first j opens the first message, then each j moves one row.
  for (let i = 0; i < 13; i++) await app.keyboard.press('j')
  await app.waitFor('text:Generated body for message 16.')
  expect(app.shows('id:message-10015')).toBe(true)
  // The scroll can still be settling on a busy host; it must end with the row fully visible.
  await app.waitUntil(() => app.layout('id:message-10015')?.clipped === false, { timeout: 2000 })
})

test('searches the generated mailbox', async () => {
  const app = await openLarge()
  await app.press('id:search-trigger')
  await app.type('id:search', 'message 4999')
  await app.waitFor('id:spotlight-mail-14998')
  await app.press('text:View all')
  await app.waitFor('text:1 message, 1 unread')
  expect(app.texts()).toContain('Synthetic message 4999')
})

test('keeps the loaded pages when a write refreshes the first page', async () => {
  const app = await open('./LargeMailboxProbe.tsx', { width: 1180, height: 760 })
  await app.setViewport(1180, 760)
  await app.waitFor('id:message-10000')
  // All mail, the classic list: its lengths from its first page on.
  await app.press('id:mailbox-all')
  await app.waitFor('text:5,000 messages, 1,667 unread')
  const all = app.texts().find(t => t.startsWith('lengths:'))!.split(',').length - 1
  const lengths = () => app.texts().find(t => t.startsWith('lengths:'))!.slice(8).split(',').map(Number).slice(all)
  expect(lengths()).toEqual([100])
  // Row 253 of All mail (message 253, unread) sits on the third page of 100 (the contract's largest
  // page). Load the second and third pages and open it.
  await app.press('id:probe-page-3')
  await app.waitFor('text:Generated body for message 253.')
  expect(app.shows('id:message-10252')).toBe(true)
  expect(lengths()).toEqual([100, 200, 300])
  // The automatic mark-read (3 s) writes, and the first page loads again.
  await app.waitFor('text:5,000 messages, 1,666 unread', { timeout: 6000 })
  await app.wait(300)
  // The later pages are still there: the open row stays listed and j moves on to the next one
  // (with only the first page, j would start again at the top).
  expect(app.shows('id:message-10252')).toBe(true)
  await app.keyboard.press('j')
  await app.waitFor('text:Generated body for message 254.')
  expect(app.shows('id:message-10253')).toBe(true)
  // The rows never dropped back to the first page while it and the others loaded again.
  expect(lengths()).toEqual([100, 200, 300])
})

test('holding j asks to render only where the reader stops', async () => {
  const app = await open('./LargeMailboxProbe.tsx', { width: 1180, height: 760 })
  await app.setViewport(1180, 760)
  await app.waitFor('id:message-10000')
  const renders = () => app.texts().find(t => t.startsWith('renders:'))!.slice(8).split(',').filter(Boolean).map(Number)
  // Twelve steps, 30 ms apart.
  await app.press('id:probe-hold-j')
  await app.waitFor('text:Generated body for message 14.')
  await app.wait(300)
  // The first message renders at once; the ones passed quickly do not; the last one does.
  expect(renders()[0]).toBe(10000)
  expect(renders().at(-1)).toBe(10013)
  expect(renders().length <= 3).toBe(true)
})
