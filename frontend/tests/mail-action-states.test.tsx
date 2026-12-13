import { expect, test } from 'nsh/test'
import { openAt } from './helpers'
import type { App } from './helpers'

// Headless, a right click needs a desktop platform.
const openStates = () => openAt('./MailActionStates.tsx', 'id:message-2', { platform: 'macos' })

async function archive(app: App, id: number) {
  await app.rightClick('id:message-' + id)
  await app.waitFor(`id:message-actions-${id}-item-archive`)
  await app.press(`id:message-actions-${id}-item-archive`)
}

test('a running action says it is working, then reports the outcome with Undo', async () => {
  const app = await openStates()
  await app.press('id:probe-running')
  await archive(app, 2)
  await app.waitFor('text:Working…')
  expect(app.shows('text:Undo')).toBe(false)
  // The action is read again until it ends (the fixture finishes it on the first read).
  await app.waitFor('text:Message archived', { timeout: 4000 })
  expect(app.shows('text:Working…')).toBe(false)
  expect(app.shows('text:Undo')).toBe(true)
  await app.waitFor('id:message-2', { state: 'gone' })
})

test('a partial action names what failed and offers no Undo', async () => {
  const app = await openStates()
  await app.press('id:probe-partial')
  await app.press('id:select-2')
  await app.waitFor('id:select-102')
  await app.press('id:select-102')
  await archive(app, 2)
  await app.waitFor('text:1 message did not change')
  expect(app.texts()).toContain('The provider refused the change')
  expect(app.shows('text:Undo')).toBe(false)
})

test('a failed action shows the reason as an error', async () => {
  const app = await openStates()
  await app.press('id:probe-failed')
  await archive(app, 2)
  await app.waitFor('text:The action did not finish')
  expect(app.texts()).toContain('The provider refused the change')
  expect(app.shows('text:Undo')).toBe(false)
  // Nothing moved: the message is still listed.
  expect(app.shows('id:message-2')).toBe(true)
})

test('an uncertain action asks to check before trying again', async () => {
  const app = await openStates()
  await app.press('id:probe-uncertain')
  await archive(app, 2)
  await app.waitFor('text:The server did not confirm the change')
  expect(app.texts()).toContain('The provider did not confirm the change')
  expect(app.shows('text:Undo')).toBe(false)
})

async function rename(app: App, name: string) {
  await app.rightClick('id:mailbox-1:Projects')
  await app.waitFor('id:folder-actions-1:Projects-item-rename')
  await app.press('id:folder-actions-1:Projects-item-rename')
  await app.waitFor('id:folder-name')
  await app.clear('id:folder-name')
  await app.type('id:folder-name', name)
  await app.press('id:folder-submit')
}

test('a folder change that is still running is followed to its end', async () => {
  const app = await openStates()
  await app.press('id:probe-folder-running')
  await rename(app, 'Ventures')
  await app.waitFor('text:Renamed to Ventures', { timeout: 4000 })
  await app.waitFor('id:mailbox-1:Ventures')
})

test('a folder change the server refused keeps the dialog open with its reason', async () => {
  const app = await openStates()
  await app.press('id:probe-folder-failed')
  await rename(app, 'Ventures')
  await app.waitFor('text:The provider refused the folder change')
  expect(app.shows('id:folder-dialog')).toBe(true)
  expect(app.shows('id:mailbox-1:Projects')).toBe(true)
})
