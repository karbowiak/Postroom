// Unit tests for the pure modules and the fixture backend's mail routes.
import { expect, test } from 'nsh/test'
import { connect } from '../connect'
import { dateOnly, dateTime, dayTime, fileSize, formatCount, plural, relativeTime, shortTime } from '../data/format'
import { mailListDate, mailSender } from '../data/mail'
import { sameData } from '../data/mailHighlight'
import { initials } from '../data/people'
import { inboxPath, mailboxSections, mailboxTitle } from '../data/mailboxes'
import { parseWorkspacePath, routePath } from '../data/routes'
import { createFixtureStore } from '../fixtures/store'
import { mailQuery } from '../state/mail'
import { typedShortcut } from '../state/shortcuts'
import { hexToOklch, postroomTheme } from '../ui/palette'
import config from '../nsh.json'
import type { KeyEvent } from 'nsh/types'

test('parses and formats workspace paths as the reference does', () => {
  for (const path of ['/mail/inbox', '/mail/all', '/mail/42', '/mail/archive', '/mail/deleted', '/mail/account/2/sent',
    '/mail/folder/Projects/2026', '/mail/drafts', '/mail/files', '/mail/bundle/3/inbox', '/mail/bundle/3/archive',
    '/mail/bundle/3/account/2/all', '/calendar', '/contacts/abc', '/settings/accounts', '/connect']) {
    expect(routePath(parseWorkspacePath(path)!)).toBe(path)
  }
  expect(routePath({ view: 'mail', mail: { kind: 'files', tagId: 3 } })).toBe('/mail/files')
  expect(parseWorkspacePath('/')).toEqual({ view: 'mail', mail: { kind: 'folder', folder: 'INBOX' } })
  expect(parseWorkspacePath('/mail/bundle/3/archive')).toEqual({ view: 'mail', mail: { kind: 'collection', collection: 'archive', tagId: 3 } })
  expect(parseWorkspacePath('/nowhere')).toBe(null)
  expect(parseWorkspacePath('/mail/0')).toBe(null)
})

test('builds the mailbox sidebar from folders and accounts', () => {
  const { mail } = createFixtureStore()
  const sections = mailboxSections(mail.folders, mail.accounts)
  expect(sections.map(s => s.label)).toEqual([null, 'Personal', 'Work'])
  expect(sections[0]!.items.map(i => i.label)).toEqual(['Inbox', 'All mail', 'Drafts', 'Outbox', 'Sent', 'Junk', 'Deleted', 'Archive', 'Files'])
  expect(sections[1]!.items.map(i => i.label)).toEqual(['Inbox', 'Sent', 'Junk', 'Deleted', 'Archive', 'Projects'])
  expect(mailboxTitle({ kind: 'collection', collection: 'trash', mailAccountId: 2 }, mail.accounts)).toBe('Deleted · Work')
})

test('formats senders and list dates', () => {
  expect(mailSender('"Ada Lovelace" <ada@example.test>')).toEqual({ name: 'Ada Lovelace', address: 'ada@example.test' })
  expect(mailSender('ada@example.test')).toEqual({ name: 'ada@example.test', address: 'ada@example.test' })
  // The API's senderName (the From display name) wins over the address.
  expect(mailSender('ada@example.test', 'Ada Lovelace')).toEqual({ name: 'Ada Lovelace', address: 'ada@example.test' })
  expect(mailSender('ada@example.test', ' ')).toEqual({ name: 'ada@example.test', address: 'ada@example.test' })
  const now = Date.UTC(2026, 11, 7, 11, 0)
  // Display zone Europe/Copenhagen: UTC+1 in December, UTC+2 in summer.
  expect(mailListDate('2026-12-07T09:18:00Z', now)).toBe('10:18')
  expect(mailListDate('2026-12-06T23:30:00Z', now)).toBe('00:30')
  expect(mailListDate('2026-12-06T17:30:00Z', now)).toBe('Yesterday')
  expect(mailListDate('2026-12-04T14:05:00Z', now)).toBe('Fri')
  expect(mailListDate('2026-11-24T15:00:00Z', now)).toBe('24 Nov')
  expect(mailListDate('2025-11-24T15:00:00Z', now)).toBe('24 Nov 2025')
  expect(mailListDate(null, now)).toBe('Unknown date')
})

test('derives the palette from the accent hue', () => {
  // Tailwind 4's emerald-700 is oklch(50.8% 0.118 165.612), a wide-gamut color whose sRGB form is
  // #047857: lightness and hue match, chroma is lower inside sRGB.
  const emerald = hexToOklch('#047857')
  expect(Math.round(emerald.l * 1000)).toBe(508)
  expect(Math.round(emerald.h * 10)).toBe(1656)
  expect(emerald.c > 0.1 && emerald.c < 0.118).toBe(true)
  const light = postroomTheme().cssVars.light!
  expect(light.border).toBe('oklch(91.5% 0.006 165.61)')
  expect(light.primary).toBe('#047857')
})

test('keeps nsh.json in step with the palette module', () => {
  // nsh.json holds the generated theme so the first frame has it; run bun scripts/write-theme.ts after palette changes.
  const { light, dark } = postroomTheme().cssVars
  expect(config.theme.cssVars.light).toEqual(light)
  expect(config.theme.cssVars.dark).toEqual(dark)
})

test('serves mail from the fixture backend through the typed client', async () => {
  const { api } = connect({ mode: 'fixtures', store: createFixtureStore(undefined, { cards: false }) })
  const ids = async (...args: Parameters<typeof mailQuery>) =>
    (await api.get('/api/messages', { query: mailQuery(...args) })).messages.map(message => message.id)
  expect(await ids({ kind: 'folder', folder: 'INBOX' }, 'all', '')).toEqual([1, 2, 3, 4, 5])
  expect(await ids({ kind: 'folder', folder: 'INBOX' }, 'unread', '')).toEqual([1, 2])
  expect(await ids({ kind: 'folder', folder: 'INBOX' }, 'attachments', '')).toEqual([1, 2, 4, 5])
  expect(await ids({ kind: 'collection', collection: 'sent' }, 'all', '')).toEqual([7])
  expect(await ids({ kind: 'all' }, 'all', '')).toEqual([1, 2, 3, 7, 4, 5, 6])
  expect(await ids({ kind: 'folder', folder: 'INBOX', mailAccountId: 2 }, 'all', '')).toEqual([1, 3])
  expect(await ids({ kind: 'folder', folder: 'INBOX' }, 'all', 'travel')).toEqual([2])
  const page = await api.get('/api/messages', { query: mailQuery({ kind: 'all' }, 'all', '') })
  expect('text' in page.messages[0]!).toBe(false)
  await expect(api.get('/api/messages/{id}', { params: { id: 999 } })).rejects.toMatchObject({ status: 404 })
})

test('applies mail actions in the fixture backend', async () => {
  const { api } = connect({ mode: 'fixtures', store: createFixtureStore(undefined, { cards: false }) })
  const result = await api.post('/api/actions', { body: { action: 'archive', placementIds: [2], requestId: '00000000-0000-4000-8000-000000000001' } })
  expect(result.state).toBe('done')
  expect((await api.get('/api/messages/{id}', { params: { id: 2 } })).placements[0]!.folder).toBe('Archive')
  await api.post('/api/actions', { body: { action: 'read', placementIds: [1], requestId: '00000000-0000-4000-8000-000000000002' } })
  expect((await api.get('/api/messages/{id}', { params: { id: 1 } })).placements[0]!.seen).toBe(true)
})

test('renders HTML through the render and frame endpoints', async () => {
  const { api } = connect({ mode: 'fixtures', store: createFixtureStore(undefined, { cards: false }) })
  const rendered = await api.post('/api/messages/{id}/render', { params: { id: 2 }, body: {} })
  expect(rendered.externalCount).toBe(1)
  const token = rendered.frameUrl!.match(/t=([^&]+)/)![1]!
  const html = await api.get('/api/messages/{id}/frame', { params: { id: 2 }, query: { t: token } })
  expect(html).toContain('Your seat is reserved')
  expect((await api.post('/api/messages/{id}/render', { params: { id: 1 }, body: {} })).frameUrl).toBe(null)
})

test('shows one Folders section for a single mail account', () => {
  const { mail } = createFixtureStore()
  const one = mail.accounts.slice(0, 1)
  const sections = mailboxSections(mail.folders, one)
  expect(sections.map(s => s.label)).toEqual([null, 'Folders'])
  expect(sections[1]!.items.map(i => i.label)).toEqual(['Projects'])
})

test("leaves the provider's Drafts folder out: Postroom's Drafts stands for it", () => {
  const { mail } = createFixtureStore()
  const one = mail.accounts.slice(0, 1)
  const drafts = { ...mail.folders.find(box => box.accountId === one[0]!.id && box.path === 'Projects')!, id: 999, path: 'Drafts', role: 'drafts' }
  const sections = mailboxSections([...mail.folders, drafts], one)
  expect(sections[1]!.items.map(i => i.label)).toEqual(['Projects'])
})

test('formats dates in the display zone, sizes, counts and relative times', () => {
  // 23:30 UTC on 6 December is 00:30 on 7 December in Copenhagen.
  const late = Date.UTC(2026, 11, 6, 23, 30)
  expect(dateTime(late)).toBe('7 Dec 2026, 00:30')
  expect(dateTime(late / 1000)).toBe('7 Dec 2026, 00:30')
  expect(dayTime(late)).toBe('7 Dec, 00:30')
  expect(dateOnly(late)).toBe('7 Dec 2026')
  expect(shortTime(late, Date.UTC(2026, 11, 7, 11, 0))).toBe('00:30')
  expect(shortTime(late, Date.UTC(2026, 11, 8, 11, 0))).toBe('7 Dec 00:30')
  expect(dateTime(null)).toBe('')
  const now = Date.UTC(2026, 11, 7, 11, 0)
  expect(relativeTime(now - 10_000, now)).toBe('just now')
  expect(relativeTime(now + 40_000, now)).toBe('in 40 s')
  expect(relativeTime(now - 5 * 60_000, now)).toBe('5 min ago')
  expect(relativeTime(now + 3 * 86_400_000, now)).toBe('in 3 days')
  expect(relativeTime(null, now)).toBe('never')
  expect(relativeTime(null, now, '—')).toBe('—')
  expect(fileSize(0)).toBe('0 B')
  expect(fileSize(-5)).toBe('0 B')
  expect(fileSize(0.5)).toBe('1 B')
  expect(fileSize(900)).toBe('900 B')
  expect(fileSize(482_000)).toBe('471 KB')
  expect(fileSize(1_572_864)).toBe('1.5 MB')
  expect(formatCount(12480)).toBe('12,480')
  expect(plural(1, 'message')).toBe('1 message')
  expect(plural(1200, 'person', 'people')).toBe('1,200 people')
})

test('shares people\'s initials, the Inbox path and highlight equality', () => {
  expect(initials('Ada Lovelace')).toBe('AL')
  expect(initials('"Kettle & Co" <orders@kettle.example>')).toBe('K&')
  expect(initials('desk@gallery.example')).toBe('DG')
  expect(initials('')).toBe('?')
  const store = createFixtureStore()
  const account = store.mail.folders[0]!.accountId
  expect(inboxPath(store.mail.folders, account)).toBe('INBOX')
  expect(inboxPath([], 99)).toBe('INBOX')
  expect(sameData({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] })).toBe(true)
  expect(sameData({ a: [1, { b: 'x' }] }, { a: [1, { b: 'y' }] })).toBe(false)
  expect(sameData([1], { 0: 1 })).toBe(false)
})

test('?, / and ! are their shortcuts by the character typed, on any layout', () => {
  const key = (key: string, code: string, held: Partial<KeyEvent['modifiers']> = {}, repeat = false) =>
    ({ key, repeat, modifiers: { control: false, alt: false, shift: false, platform: false, altGraph: false, ...held } })
  // Danish: ? is Shift and the key right of 0 (the US layout's -), / is Shift+7.
  expect(typedShortcut(key('?', 'Minus', { shift: true }))).toEqual({ id: 'help', keys: 'shift+/' })
  expect(typedShortcut(key('/', 'Digit7', { shift: true }))).toEqual({ id: 'search', keys: '/' })
  // US, and French AZERTY's unshifted ! key.
  expect(typedShortcut(key('?', 'Slash', { shift: true }))).toEqual({ id: 'help', keys: 'shift+/' })
  expect(typedShortcut(key('!', 'Slash'))).toEqual({ id: 'junk', keys: 'shift+1' })
  // AltGr types with Control on Windows; Command and Control alone make a command, not a character.
  expect(typedShortcut(key('?', 'Minus', { control: true, alt: true, altGraph: true }))?.id).toBe('help')
  expect(typedShortcut(key('?', 'Minus', { shift: true, platform: true }))).toBe(undefined)
  expect(typedShortcut(key('?', 'Minus', { shift: true, control: true }))).toBe(undefined)
  // A held key fires once; the key's place without its character is no shortcut.
  expect(typedShortcut(key('?', 'Minus', { shift: true }, true))).toBe(undefined)
  expect(typedShortcut(key('_', 'Slash', { shift: true }))).toBe(undefined)
})
