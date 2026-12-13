import { expect, test } from 'nsh/test'
import { fromAccountMenu, openAt, selected } from './helpers'
import type { App } from './helpers'

const openWide = (width: number, entry?: string, height = 900) =>
  openAt(entry ?? './FixtureApp.tsx', 'id:message-2', { width, height, ...(entry ? {} : { host: { params: { cards: false } } }) })
// The macOS host does not report Shift+/ (?) to keymap bindings, though Shift+1 (!) arrives: only the
// headless engine (where holding a modifier works) and a browser (which has Forward) press it.
const pressesQuestionMark = async (app: App) =>
  await app.keyboard.down('shift').then(() => app.keyboard.up('shift')).then(() => true, () => false)
  || await app.forward().then(() => true, () => false)

test('the empty spotlight offers quick actions, recent searches and what is coming up', async () => {
  const app = await openWide(1440)
  await app.keyboard.press('mod+k')
  await app.waitFor('id:spotlight-start')
  for (const label of ['Inbox', 'All mail', 'Needs review', 'Today', 'Contacts', 'Activity', 'Appearance', 'Connect MCP']) {
    expect(app.texts()).toContain(label)
  }
  expect(app.texts()).toContain('Searches you open appear here.')
  // The next two weeks from the fixture clock: tomorrow's climbing session leads.
  await app.waitFor('id:spotlight-upcoming >> text:Climbing')
  expect(selected(app, 'id:quick-action-0')).toBe(true)
  await app.keyboard.press('right')
  expect(selected(app, 'id:quick-action-1')).toBe(true)
  await app.keyboard.press('down')
  expect(selected(app, 'id:quick-action-5')).toBe(true)
  await app.keyboard.press('left')
  await app.keyboard.press('enter')
  // Tile 4 is Contacts.
  await app.waitFor('id:contacts-page')
  expect(app.shows('id:spotlight')).toBe(false)
})

test('opened searches are remembered until cleared', async () => {
  const app = await openWide(1440)
  await app.keyboard.press('mod+k')
  await app.type('id:search', 'workshop')
  await app.waitFor('id:spotlight-mail-3')
  await app.keyboard.press('enter')
  await app.waitFor('text:theo@atlas.example')
  // The spotlight keeps its query; cleared, it shows the search that was opened.
  await app.keyboard.press('mod+k')
  await app.clear('id:search')
  await app.waitFor('id:spotlight-recent >> text:workshop')
  expect(JSON.parse(app.storage()['postroom.recent-searches'] ?? '[]')).toEqual(['workshop'])
  await app.press('id:spotlight-recent-clear')
  await app.waitFor('text:Searches you open appear here.')
  expect(app.storage()['postroom.recent-searches']).toBe(undefined)
})

test('mod+k toggles the spotlight and Ctrl+Shift+Tab steps back a category', async () => {
  const app = await openWide(1440, '../App.tsx')
  await app.keyboard.press('mod+k')
  await app.waitFor('id:spotlight')
  // Mail is searched: the modes show, and with two accounts the account picker.
  expect(app.shows('id:spotlight-modes')).toBe(true)
  expect(app.shows('id:spotlight-account')).toBe(true)
  await app.keyboard.press('ctrl+shift+tab')
  expect(selected(app, 'id:spotlight-scope-calendar')).toBe(true)
  expect(app.shows('id:spotlight-modes')).toBe(false)
  expect(app.shows('id:spotlight-account')).toBe(false)
  await app.keyboard.press('ctrl+tab')
  expect(selected(app, 'id:spotlight-scope-all')).toBe(true)
  await app.keyboard.press('mod+k')
  await app.waitFor('id:spotlight', { state: 'gone' })
})

test('an empty keyword search offers to search by meaning', async () => {
  const app = await openWide(1440)
  await app.keyboard.press('mod+k')
  await app.press('id:spotlight-mode-keyword')
  await app.type('id:search', 'zzqx')
  await app.waitFor('id:spotlight-empty')
  expect(app.texts()).toContain('No matches for “zzqx”')
  await app.press('id:spotlight-by-meaning')
  expect(selected(app, 'id:spotlight-mode-semantic')).toBe(true)
})

test('marks every query word in a result and shows all matching people', async () => {
  const app = await openWide(1440)
  await app.keyboard.press('mod+k')
  await app.type('id:search', 'new date')
  await app.waitFor('id:spotlight-mail-3')
  // Each word is marked on its own, the words between them are not.
  expect(app.spanStyle('id:spotlight-mail-3 >> text:new').backgroundColor).toBeTruthy()
  expect(app.spanStyle('id:spotlight-mail-3 >> text:date').backgroundColor).toBeTruthy()
  expect(app.spanStyle('id:spotlight-mail-3 >> text:for the').backgroundColor ?? null).toBe(null)
  await app.clear('id:search')
  await app.type('id:search', 'theo')
  await app.waitFor('id:spotlight-mail-3')
  // The detail line is marked too: the sender's name.
  expect(app.spanStyle('id:spotlight-mail-3 >> text:Theo').backgroundColor).toBeTruthy()
  await app.press('id:spotlight-scope-contacts')
  await app.clear('id:search')
  await app.type('id:search', 'ada')
  await app.waitFor('id:spotlight-all-contacts')
  await app.press('id:spotlight-all-contacts')
  await app.waitFor('id:contacts-page')
  expect(app.value('id:contacts-filter')).toBe('ada')
})

test('the spotlight footer opens the shortcut sheet; ? opens it too', async () => {
  const app = await openWide(1440)
  await app.keyboard.press('mod+k')
  await app.press('id:spotlight-help')
  await app.waitFor('id:shortcut-help')
  expect(app.shows('id:spotlight')).toBe(false)
  for (const label of ['NAVIGATION', 'MAIL', 'CALENDAR', 'SEARCH', 'GENERAL', 'Move to Trash', 'Move to Junk', 'Show keyboard shortcuts']) {
    expect(app.texts()).toContain(label)
  }
  await app.keyboard.press('escape')
  await app.waitFor('id:shortcut-help', { state: 'gone' })
  if (!(await pressesQuestionMark(app))) return
  await app.keyboard.press('shift+/')
  await app.waitFor('id:shortcut-help')
})

test('Delete moves the open message to Trash and ! moves it to Junk', async () => {
  const app = await openWide(1440)
  // Personal messages: that account has a Deleted and a Junk folder in the fixtures.
  await app.press('id:message-4')
  await app.waitFor('id:reader >> text:June Lin')
  await app.keyboard.press('delete')
  await app.waitFor('text:Moved to Deleted')
  expect(app.shows('id:message-4')).toBe(false)
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  await app.keyboard.press('shift+1')
  await app.waitFor('text:Marked as junk')
  expect(app.shows('id:message-2')).toBe(false)
})

test('the mail keys leave the page alone while a dialog is open', async () => {
  const app = await openWide(1440)
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  await app.keyboard.press('mod+k')
  await app.press('id:spotlight-help')
  await app.waitFor('id:shortcut-help')
  await app.keyboard.press('backspace')
  await app.keyboard.press('escape')
  await app.waitFor('id:shortcut-help', { state: 'gone' })
  // Outside the dialog the same key acts, so only this press moves a message.
  await app.keyboard.press('backspace')
  await app.waitFor('text:Moved to Deleted')
  expect(app.texts().filter(text => text === 'Moved to Deleted').length).toBe(1)
})

test('a toast shows its tone and closes from its button', async () => {
  const app = await openWide(1440)
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  await app.press('id:action-archive')
  await app.waitFor('text:Message archived')
  // Mail actions speak in the neutral tone: a light dot on the dark toast.
  expect(app.shows('id:toast-dot')).toBe(true)
  await app.press('id:toast-close')
  await app.waitFor('id:toast', { state: 'gone' })
})

test('on a phone a toast is a bar along the bottom edge; one with Undo stays eight seconds', async () => {
  const app = await openAt('./FixtureApp.tsx', 'id:message-2', { width: 390, height: 900, clock: true, host: { params: { cards: false } } })
  await app.press('id:message-2')
  await app.waitFor('text:tickets@northline.example')
  await app.press('id:action-archive')
  await app.waitFor('id:toast')
  const bar = app.layout('id:toast')!
  expect(bar.width).toBe(390)
  expect(bar.y + bar.height).toBeGreaterThan(900 - 60)
  // Undo needs time to reach: past a plain toast's three seconds it is still there.
  await app.wait(3300)
  expect(app.shows('id:toast-action')).toBe(true)
  await app.waitFor('id:toast', { state: 'gone' })
})

test('on a phone the spotlight fills the screen and its back arrow closes it', async () => {
  const app = await openWide(390)
  await app.press('id:phone-search')
  await app.waitFor('id:spotlight-back')
  expect(app.layout('id:spotlight-results')!.width).toBe(390)
  await app.press('id:spotlight-back')
  await app.waitFor('id:spotlight', { state: 'gone' })
})

test('the status bar leaves phones and narrow windows', async () => {
  const app = await openWide(1180)
  await app.waitFor('id:status-bar')
  expect(app.texts()).toContain('Nextcloud synced')
  expect(app.shows('id:status-mails-icon')).toBe(true)
  await app.setViewport(740, 900)
  await app.waitFor('id:status-bar', { state: 'gone' })
})

test('the account menu\'s color mode saves the mode with the appearance settings', async () => {
  const app = await openWide(1440)
  await app.setColorScheme('light')
  await fromAccountMenu(app, 'color-mode')
  await app.waitUntil(() => (app.storage()['postroom.appearance'] ?? '').includes('dark'))
  expect(JSON.parse(app.storage()['postroom.appearance']!)).toEqual({ mode: 'dark' })
  await fromAccountMenu(app, 'settings')
  await app.press('id:settings-nav-appearance')
  await app.waitFor('id:settings-section-appearance')
  expect(selected(app, 'label:Color mode >> label:Dark')).toBe(true)
})

test('without a mailbox, Mail and the other pages point to Settings → Accounts', async () => {
  const app = await openAt('./FixtureApp.tsx', 'text:No mailbox connected yet', { width: 1440, height: 900, host: { params: { noMailbox: true } } })
  // Mail says so in its list; the band is for the other pages.
  expect(app.shows('id:account-notice')).toBe(false)
  await app.press('id:nav-calendar')
  await app.waitFor('id:account-notice')
  await app.press('id:account-notice-connect')
  await app.waitFor('id:settings-page')
  expect(app.shows('id:account-notice')).toBe(false)
  await app.press('id:nav-mail')
  await app.press('id:connect-mailbox')
  await app.waitFor('id:settings-page')
})

test('the search stays in the middle of the top bar at every width, and a phone has only its icon', async () => {
  for (const width of [1920, 1440, 1180, 900, 760]) {
    const app = await openAt('./FixtureApp.tsx', 'id:search-trigger', { width, height: 800, host: { params: { cards: false } } })
    const search = app.layout('id:search-trigger')!
    expect(Math.abs(search.x + search.width / 2 - width / 2) <= 1).toBe(true)
  }
  const phone = await openAt('./FixtureApp.tsx', 'id:phone-search', { width: 390, height: 844, host: { params: { cards: false } } })
  expect(phone.shows('id:search-trigger')).toBe(false)
})
