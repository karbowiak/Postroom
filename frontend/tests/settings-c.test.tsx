// Settings: Tags & bundles and Mail sections. Tag writes must show in Mail's bundle bar.
import { expect, test } from 'nsh/test'
import { fromAccountMenu, openAt } from './helpers'
import type { App } from './helpers'

async function openSettings(section: string) {
  const app = await openAt('./FixtureApp.tsx', 'id:settings-page', { host: { params: { initialPath: '/settings' } } })
  await app.press('id:settings-nav-' + section)
  return app
}

async function toMail(app: App) {
  await app.press('label:Mail >> nth=0')
  await app.waitFor('id:tag-filter')
}

/** The tags Mail offers in its header's tag filter menu, in order. */
async function mailTags(app: App) {
  await app.press('id:tag-filter')
  await app.waitFor('id:tag-filter-item-1')
  // The open menu's items come last on screen; tag names also show on the cards behind it.
  const texts = app.texts()
  const names = texts.slice(texts.lastIndexOf('MCP ready') + 1).filter(text => ['Studio', 'Travel', 'Orders', 'Personal', 'Finance', 'Receipts', 'Paper receipts'].includes(text))
  await app.keyboard.press('escape')
  return names
}

async function toTags(app: App) {
  await fromAccountMenu(app, 'settings')
  await app.waitFor('id:settings-page')
  await app.press('id:settings-nav-tags')
  await app.waitFor('id:tag-row-Studio')
}

test('creates, edits, reorders and deletes a tag that Mail shows', async () => {
  const app = await openSettings('tags')
  await app.waitFor('id:tag-row-Studio')

  // Create
  await app.press('id:tag-new')
  await app.waitFor('id:tag-editor')
  await app.type('id:tag-name', 'Receipts')
  await app.press('id:tag-save')
  await app.waitFor('id:tag-row-Receipts')
  await app.waitFor('id:tag-editor', { state: 'gone' })
  await toMail(app)
  expect(await mailTags(app)).toContain('Receipts')

  // Edit: rename
  await toTags(app)
  await app.press('label:Edit Receipts')
  await app.waitFor('id:tag-editor')
  await app.clear('id:tag-name')
  await app.type('id:tag-name', 'Paper receipts')
  await app.press('id:tag-save')
  await app.waitFor('id:tag-row-Paper receipts')
  await toMail(app)
  const before = await mailTags(app)
  expect(before).not.toContain('Receipts')
  expect(before.indexOf('Paper receipts') > before.indexOf('Finance')).toBe(true)

  // Reorder: one step up puts it above Finance
  await toTags(app)
  await app.press('label:Move Paper receipts up')
  await app.waitFor('text:Saved')
  await toMail(app)
  const after = await mailTags(app)
  expect(after.indexOf('Paper receipts') < after.indexOf('Finance')).toBe(true)

  // Delete, after confirming
  await toTags(app)
  await app.press('label:Edit Paper receipts')
  await app.press('id:tag-delete')
  await app.waitFor('id:tag-delete-dialog')
  await app.press('id:tag-delete-confirm')
  await app.waitFor('id:tag-row-Paper receipts', { state: 'gone' })
  await toMail(app)
  expect(await mailTags(app)).not.toContain('Paper receipts')
})

test('a tag that is still on messages cannot be deleted', async () => {
  const app = await openSettings('tags')
  await app.waitFor('id:tag-row-Studio')
  await app.press('label:Edit Studio')
  await app.press('id:tag-delete')
  await app.press('id:tag-delete-confirm')
  await app.waitFor('id:tag-error')
  expect(app.shows('id:tag-row-Studio')).toBe(true)
})

test('adds a tag from the library', async () => {
  const app = await openSettings('tags')
  await app.waitFor('id:preset-Bills')
  await app.press('label:Add Bills')
  await app.waitFor('id:tag-row-Bills')
  expect(app.shows('id:preset-Bills')).toBe(false)
})

test('saves the signature and keeps it', async () => {
  const app = await openSettings('mail')
  await app.waitFor('id:signature')
  await app.waitUntil(() => (app.value('id:signature') ?? '').includes('Alex Morgan'))
  await app.clear('id:signature')
  await app.type('id:signature', 'Alex · Studio')
  await app.waitFor('text:Saved')
  await app.press('id:settings-nav-profile')
  await app.press('id:settings-nav-mail')
  await app.waitUntil(() => app.value('id:signature') === 'Alex · Studio')
})

test('turns on tag mirroring for an account', async () => {
  const app = await openSettings('mail')
  await app.waitFor('id:mirror-2')
  await app.press('id:mirror-2')
  await app.waitFor('text:Saved')
})

test('tags show their usage and the server keywords with counts', async () => {
  const app = await openSettings('tags')
  await app.waitFor('id:tag-row-Studio')
  await app.waitFor('id:server-keywords')
  expect(app.shows('id:server-keyword-Later')).toBe(true)
  expect(app.shows('id:server-keyword-Clients')).toBe(true)
  expect(app.texts().some(text => /^\d[\d,]* tagged( · \d+ suggested)?$/.test(text))).toBe(true)
  expect(app.texts()).not.toContain('Keyword counts are not available from this server yet.')
})
