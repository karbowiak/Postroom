import { expect, test } from 'nsh/test'
import { openAt } from './helpers'

// The small seed: June's message (4) in the Inbox and Alex's sent reply to it (7).
const openInbox = () => openAt('./FixtureApp.tsx', 'id:message-4', { width: 1440, height: 900, host: { params: { cards: false } } })

test('the reader lists the conversation around the open message and maps it', async () => {
  const app = await openInbox()
  await app.press('id:message-4')
  // The sent reply follows June's message as a row, and the map has a block for each.
  await app.waitFor('id:conversation-7')
  expect(app.texts()).toContain('Sent')
  await app.waitFor('id:conversation-map')
  await app.waitFor('id:map-open')
  await app.waitFor('id:map-m7')
  expect(app.shows('id:conversation-viewport')).toBe(true)
})

test('pressing a message of the conversation opens it, and the one before becomes a row', async () => {
  const app = await openInbox()
  await app.press('id:message-4')
  await app.waitFor('id:conversation-7')
  await app.press('id:conversation-7')
  await app.waitFor('id:conversation-4')
  expect(app.shows('id:conversation-7')).toBe(false)
  expect(app.texts()).toContain('Both sound good. I’ll go on Saturday.')
})

test('the map scrolls the reader to its bottom and back to its top', async () => {
  // Short enough that June's message and the reply under it do not fit.
  const app = await openAt('./FixtureApp.tsx', 'id:message-4', { width: 1440, height: 560, host: { params: { cards: false } } })
  await app.press('id:message-4')
  await app.waitFor('id:map-bottom')
  expect(app.accessibility('id:map-top')?.disabled).toBe(true)
  await app.press('id:map-bottom')
  await app.waitUntil(() => app.accessibility('id:map-bottom')?.disabled === true)
  expect(app.accessibility('id:map-top')?.disabled).toBe(false)
  await app.press('id:map-top')
  await app.waitUntil(() => app.accessibility('id:map-top')?.disabled === true)
})

test('a message without a conversation shows no rows', async () => {
  const app = await openInbox()
  await app.press('id:message-1')
  await app.waitFor('id:reader-open-message')
  expect(app.shows('id:conversation-4')).toBe(false)
  expect(app.shows('id:conversation-7')).toBe(false)
})
