import { expect, test } from 'nsh/test'
import { headless, holding, openAt } from './helpers'
import { sameMailbox } from '../data/mailboxes'
import { mailTextSegments, mailtoDraft } from '../data/mail'

const openClassic = (width = 1440, height = 900, params: Record<string, unknown> = { cards: false }, ready = 'id:message-1', platform?: 'macos') =>
  openAt('./FixtureApp.tsx', ready, { width, height, platform, host: { params } })

test('Drafts and Outbox are different mailboxes', () => {
  expect(sameMailbox({ kind: 'queue', queue: 'drafts' }, { kind: 'queue', queue: 'outbox' })).toBe(false)
  expect(sameMailbox({ kind: 'queue', queue: 'drafts' }, { kind: 'queue', queue: 'drafts' })).toBe(true)
})

test('plain-text links and mailto drafts are read as the reference reads them', () => {
  const parts = mailTextSegments('See https://gallery.example/show. Or mailto:desk@gallery.example?subject=Hi+there')
  expect(parts.filter(p => p.type === 'link').map(p => p.type === 'link' ? p.href : '')).toEqual(['https://gallery.example/show', 'mailto:desk@gallery.example?subject=Hi+there'])
  expect(mailtoDraft('mailto:desk@gallery.example?subject=Tickets')).toEqual({ to: ['desk@gallery.example'], subject: 'Tickets' })
  expect(mailTextSegments('ftp://example.test/file').every(p => p.type === 'text')).toBe(true)
})

test('links in a plain-text body open outside the app or start a message', async () => {
  const app = await openClassic()
  await app.press('id:message-4')
  await app.waitFor('text:https://gallery.example/winter-show')
  await app.press('text:https://gallery.example/winter-show')
  await app.waitUntil(() => app.openedUrls().includes('https://gallery.example/winter-show'))
  await app.press('text:mailto:desk@gallery.example?subject=Tickets')
  await app.waitFor('label:Remove desk@gallery.example')
  expect(app.value('id:composer-subject')).toBe('Tickets')
})

test('the reader says when a message cannot be opened, and closes it', async () => {
  const app = await openClassic(1440, 900, { cards: false, initialPath: '/mail/999' }, 'id:reader-error')
  expect(app.texts()).toContain('This message could not be opened')
  await app.press('id:reader-error-close')
  await app.waitFor('id:reader-empty')
})

test('Previous and Next turn off at the ends of the list', async () => {
  const app = await openClassic()
  await app.press('id:message-1')
  await app.waitFor('id:action-previous')
  expect(app.accessibility('id:action-previous')?.disabled).toBe(true)
  expect(app.accessibility('id:action-next')?.disabled).toBe(false)
  await app.press('id:action-next')
  await app.waitFor('text:tickets@northline.example')
  await app.waitUntil(() => app.accessibility('id:action-previous')?.disabled === false)
  await app.press('id:message-5')
  await app.waitUntil(() => app.accessibility('id:action-next')?.disabled === true)
})

test('attachments sit above the body with their size and a download', async () => {
  const app = await openClassic()
  await app.press('id:message-1')
  await app.waitFor('id:reader-attachments')
  expect(app.texts()).toContain('471 KB')
  expect(app.shows('label:Download Cover proofs.pdf')).toBe(true)
})

test('a PDF attachment previews in the app on macOS, from its name or Preview', async () => {
  const app = await openClassic(1440, 900, { cards: false, files: true }, 'id:message-1', 'macos')
  await app.press('id:message-1')
  await app.waitFor('id:reader-attachments')
  await app.press('label:Cover proofs.pdf, 471 KB')
  await app.waitFor('id:attachment-pdf')
  expect(app.shows('id:attachment-preview')).toBe(true)
  await app.keyboard.press('escape')
  await app.waitFor('id:attachment-preview', { state: 'gone' })
  await app.press('label:Preview Cover proofs.pdf')
  await app.waitFor('id:attachment-pdf')
})

test('the header expands the addresses, removes tags and names server keywords', async () => {
  const app = await openClassic()
  await app.press('id:message-1')
  await app.waitFor('id:toggle-details')
  await app.press('id:toggle-details')
  await app.waitFor('id:message-details')
  expect(app.texts()).toContain('Folder')
  await app.waitFor('id:server-keyword-Later')
  await app.press('label:Remove Studio')
  await app.waitUntil(() => !app.shows('label:Remove Studio'))
})

test('empty lists say why: an empty folder and a filter with Show all mail', async () => {
  const app = await openClassic()
  await app.press('id:mailbox-1:Projects')
  await app.waitFor('text:This folder is empty')
  await app.press('label:Starred')
  await app.waitFor('text:Nothing matches this filter')
  await app.press('label:Show all mail')
  await app.waitFor('text:This folder is empty')
})

test('a pointer over a row shows its selection circle; Mod-click and Shift-click select', async () => {
  const app = await openClassic(1440, 900, { cards: false }, 'id:message-1', 'macos')
  await app.hover('id:message-3')
  await app.waitFor('id:select-3')
  if (!await holding(app, 'meta')) return
  await app.press('id:message-1')
  await app.keyboard.up('meta')
  await app.waitFor('text:1 selected')
  expect(app.shows('id:reader-empty')).toBe(true)
  await app.keyboard.down('shift')
  await app.press('id:message-3')
  await app.keyboard.up('shift')
  await app.waitFor('text:3 selected')
})

test('Suggest tags with AI queues the message and the selection', async () => {
  const app = await openClassic()
  await app.press('id:message-1')
  await app.press('id:action-suggest-tags')
  await app.waitFor('text:1 message queued for AI tags')
  await app.press('id:select-all')
  await app.press('id:bulk-suggest-tags')
  await app.waitFor('text:5 messages queued for AI tags')
})

test('on a phone the less-used reader actions are in More actions', async () => {
  const app = await openClassic(390, 844)
  await app.press('id:message-1')
  await app.waitFor('id:action-more')
  expect(app.shows('id:action-flag')).toBe(false)
  await app.press('id:action-more')
  await app.press('id:action-more-item-flag')
  await app.waitFor('text:Flag removed')
})

test('the reader toolbar shows what fits and folds the rest into More actions', async () => {
  // Wide: every action with its label.
  const wide = await openClassic(2400, 900)
  await wide.press('id:message-1')
  await wide.waitFor('id:action-reply')
  expect(wide.shows('id:action-more')).toBe(false)
  expect(wide.texts()).toContain('Reply all')
  // Between: labels go one action at a time, the least used first, before anything moves.
  const middle = await openClassic(1440, 900)
  await middle.press('id:message-1')
  await middle.waitFor('id:action-reply')
  expect(middle.texts()).toContain('Reply')
  expect(middle.texts()).toContain('Archive')
  expect(middle.texts()).not.toContain('Forward')
  expect(middle.shows('id:action-more')).toBe(false)
  // Narrower: the least-used actions move into More actions and stay reachable there.
  const narrow = await openClassic(1000, 900)
  await narrow.press('id:message-1')
  await narrow.waitFor('id:action-more')
  expect(narrow.shows('id:action-inspect')).toBe(false)
  expect(narrow.shows('id:action-archive')).toBe(true)
  await narrow.press('id:action-more')
  await narrow.waitFor('id:action-more-item-source')
})

test('Move to finds a folder in any account and moves the message there', async () => {
  const app = await openClassic()
  await app.press('id:message-2')
  await app.waitFor('id:action-move')
  await app.press('id:action-move')
  await app.waitFor('id:move-picker')
  await app.type('id:move-search', 'clie')
  await app.waitFor('id:move-to-2:Clients')
  expect(app.shows('id:move-to-1:Projects')).toBe(false)
  await app.press('id:move-to-2:Clients')
  await app.waitFor('id:move-picker', { state: 'gone' })
  await app.waitUntil(() => !app.shows('id:message-2') || app.texts().some(t => /moved/i.test(t)))
})

test('remote content is blocked until allowed once or always for the sender', async () => {
  const app = await openClassic()
  await app.press('id:message-2')
  // The seed always allows this sender (Settings → Mail rendering): block it first.
  await app.waitFor('text:Allowed for tickets@northline.example')
  await app.press('id:remote-block')
  await app.waitFor('id:remote-blocked')
  expect(app.texts()).toContain('Remote content blocked (1)')
  await app.waitFor('id:blocked-image')
  await app.press('id:remote-allow-once')
  await app.waitFor('text:Allowed for this message')
  await app.press('id:remote-always')
  await app.waitFor('text:Allowed for tickets@northline.example')
  await app.press('id:remote-block')
  await app.waitFor('id:remote-blocked')
})

test('the composer has recipient chips, Cc and Bcc, the signature and attachments', async () => {
  const app = await openClassic()
  await app.press('id:compose')
  await app.waitFor('id:composer-to')
  expect(app.accessibility('id:composer-send')?.disabled).toBe(true)
  expect(app.value('id:composer-body')).toContain('Field Notes Studio')
  await app.type('id:composer-to', 'june@fieldnotes.example,')
  await app.waitFor('label:Remove june@fieldnotes.example')
  expect(app.value('id:composer-to')).toBe('')
  await app.waitUntil(() => app.accessibility('id:composer-send')?.disabled === false)
  await app.press('id:composer-show-bcc')
  await app.waitFor('id:composer-bcc')
  expect(app.shows('id:composer-cc')).toBe(false)
  // A pick is answered headless only; a real host shows its own picker.
  if (await headless(app)) {
    app.onPick(() => [{ name: 'notes.txt', type: 'text/plain', data: new TextEncoder().encode('Synthetic notes') }])
    await app.press('id:composer-attach')
    await app.waitFor('label:Remove notes.txt')
    await app.press('label:Remove notes.txt')
    await app.waitUntil(() => !app.shows('label:Remove notes.txt'))
  }
  await app.press('id:composer-discard')
  await app.waitFor('text:Discard this draft?')
  await app.press('id:composer-discard-confirm')
  await app.waitFor('text:Draft discarded')
})

test('a link in an HTML body opens outside the app', async () => {
  const app = await openClassic()
  await app.press('id:message-2')
  await app.waitFor('text:Manage your booking')
  await app.press('text:Manage your booking')
  await app.waitUntil(() => app.openedUrls().includes('https://northline.example/manage'))
})
