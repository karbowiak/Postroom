// The first live API slice against a running backend (opt-in): enter the server, sign in with a
// password, load the status and the Inbox, open a plain-text message, see a /live update refresh the
// Inbox, sign out. With the backend's rich mail fixture (`mail` mode) it also reads an HTML message
// in the native format (its own web view; its remote image after Allow once), archives and undoes, and sends a draft to the
// fixture's synthetic recipient. With the writable DAV fixture connected it creates, edits and
// deletes an event and a contact, and issues and revokes an MCP token. It runs only while the local
// live stack answers (NOTES.md, "Live stack"); any other time its tests are skipped, so the suite
// stays hermetic.
import { expect, open, test } from 'nsh/test'
import { fromAccountMenu, readout } from './helpers'
import type { App } from './helpers'
import { liveStack } from './liveStack'

async function probeStack() {
  const probe = await open('./LiveStackProbe.tsx', { network: 'live', platform: 'macos' })
  await probe.waitUntil(() => readout(probe, 'jar') !== 'checking', { timeout: 10_000 })
  return { up: readout(probe, 'stack') === 'up', jar: readout(probe, 'jar') ?? '' }
}

const stack = process.env.POSTROOM_LIVE_STACK ? await probeStack() : { up: false, jar: '' }
const live = stack.up ? test : test.skip

async function openLive() {
  const app = await open('../ApiApp.tsx', { network: 'live', platform: 'macos', width: 1440, height: 900 })
  await app.setViewport(1440, 900)
  await app.waitFor('id:signin', { timeout: 10_000 })
  return app
}

async function signIn(app: App) {
  // A native host asks for the server first; the web build talks to its own origin.
  if (app.count('id:signin-server')) {
    await app.type('id:signin-server', liveStack.server)
    await app.press('id:signin-submit')
  }
  await app.waitFor('id:signin-email')
  await app.type('id:signin-email', liveStack.email)
  await app.type('id:signin-password', liveStack.password)
  await app.press('id:signin-submit')
  // A fixture whose public origin is the name (`localhost`) refuses the address's Origin: sign in there.
  await app.waitUntil(() => app.shows('id:nav-mail') || app.texts().includes('Request origin is not allowed.'), { timeout: 10_000 })
  if (!app.shows('id:nav-mail') && app.count('label:Change server')) {
    await app.press('label:Change server')
    await app.waitFor('id:signin-server')
    await app.clear('id:signin-server')
    await app.type('id:signin-server', liveStack.serverByName)
    await app.press('id:signin-submit')
    await app.waitFor('id:signin-password')
    await app.clear('id:signin-email')
    await app.type('id:signin-email', liveStack.email)
    await app.clear('id:signin-password')
    await app.type('id:signin-password', liveStack.password)
    await app.press('id:signin-submit')
  }
  await app.waitFor('id:nav-mail', { timeout: 10_000 })
}

const unread = (app: App, id: number) => (app.accessibility(`id:message-${id}`)?.description ?? '').startsWith('Unread')

live('an explicit Cookie header decides the session, whatever the platform jar kept', () => {
  const [captured, jar, manual, wins, placeholder] = stack.jar.split(',')
  // On macOS nsh's fetch keeps the cookie in the platform jar despite `credentials: 'omit'`
  // ("platform-jar-kept-it"); headless has no jar. The transport relies on the rest.
  console.log('platform jar after a sign-in with credentials omit:', jar)
  expect([captured, manual, wins, placeholder]).toEqual(['cookie-captured', 'manual-cookie-works', 'header-wins', 'no-session-sent'])
})

live('signs in, reads the Inbox, follows a live update and signs out', async () => {
  const app = await openLive()
  expect(app.count('id:signin-server')).toBe(1)
  await signIn(app)
  expect(app.storage()['postroom.server']).toBe(liveStack.server)

  // The Inbox (cards or classic) lists the fixture's two plain-text messages.
  await app.waitFor('id:message-1', { timeout: 10_000 })
  await app.waitFor('id:message-2')

  // Open one: the plain-text body, no HTML frame.
  await app.press('id:message-1')
  await app.waitFor('id:message-text', { timeout: 10_000 })
  expect(app.texts().some(text => text.includes(liveStack.body))).toBe(true)
  expect(app.count('id:message-html')).toBe(0)

  // Another client (its own session) marks message 2 read, or unread again on a later run; the
  // first app hears of it on /live and refetches its Inbox.
  const before = unread(app, 2)
  const other = await openLive()
  await signIn(other)
  await other.waitFor('id:message-2', { timeout: 10_000 })
  await other.press('id:message-2')
  await other.waitFor('id:action-read-state')
  // Opening it may read it (auto-read); otherwise the toolbar's Read or Unread changes it.
  const changed = await other.waitUntil(() => unread(other, 2) !== before, { timeout: 3000 }).then(() => true, () => false)
  if (!changed) await other.press('id:action-read-state')
  await other.waitUntil(() => unread(other, 2) !== before, { timeout: 10_000 })
  await app.waitUntil(() => unread(app, 2) !== before, { timeout: 15_000 })

  await app.waitFor('id:account-menu')
  await fromAccountMenu(app, 'sign-out')
  await app.waitFor('id:signin', { timeout: 10_000 })
  expect(app.texts()).toContain('You signed out.')
  expect(app.count('id:nav-mail')).toBe(0)
  // The server stays; the session does not.
  expect(app.count('id:signin-server')).toBe(0)
  await fromAccountMenu(other, 'sign-out')
  await other.waitFor('id:signin', { timeout: 10_000 })
})

live('reads native HTML, archives with Undo and sends to the synthetic recipient (rich fixture)', async () => {
  const app = await openLive()
  await signIn(app)
  const html = 'label:studio@example.test, Synthetic HTML alternative'
  const rich = await app.waitFor(html, { timeout: 10_000 }).then(() => true, () => false)
  if (!rich) {
    console.log('skipped: the stack runs the basic fixture, not the rich `mail` mode')
    await fromAccountMenu(app, 'sign-out')
    return
  }
  // A native host previews a text attachment in the app, fetched with the session.
  await app.press('label:studio@example.test, Synthetic attachment')
  await app.waitFor('label:Preview fixture-notes.txt', { timeout: 10_000 })
  await app.press('label:Preview fixture-notes.txt')
  await app.waitFor('id:attachment-preview', { timeout: 10_000 })
  await app.keyboard.press('escape')
  await app.waitFor('id:attachment-preview', { state: 'gone' })
  // Download saves to ~/Downloads (numbered if the name is taken) and offers to open it.
  await app.press('label:Download fixture-notes.txt')
  await app.waitFor('text:Saved to Downloads', { timeout: 10_000 })

  // A native host shows the backend's native document in its own web view, no frame. Its remote
  // image waits for Allow once, which renders it again with the image; Show text version still
  // gives the text part.
  await app.press(html)
  await app.waitFor('id:message-document', { timeout: 10_000 })
  expect(app.count('id:message-frame')).toBe(0)
  await app.waitFor('id:remote-blocked')
  await app.press('id:remote-allow-once')
  await app.waitFor('id:remote-allowed', { timeout: 10_000 })
  await app.press('id:toggle-text-view')
  await app.waitFor('id:message-text')
  await app.press('id:toggle-text-view')
  await app.waitFor('id:message-document')
  // Opening it reads it (auto-read); the toolbar settles on Mark unread before the archive.
  await app.waitFor('label:Mark unread', { timeout: 10_000 })

  // The backend waits for the account while background IMAP work holds it (up to 30 s; past 10 s
  // the action answers `running` and Mail polls it), so the Undo can take a while.
  await app.press('id:action-archive')
  await app.waitFor('id:toast-action', { timeout: 40_000 })
  await app.waitUntil(() => !app.shows(html), { timeout: 10_000 })
  await app.press('id:toast-action')
  await app.waitFor(html, { timeout: 15_000 })

  // Sends through the fixture's SMTP, which takes only bob@example.test and discards the message.
  // The account needs the fixture's SMTP attached (NOTES.md, "Live stack"); without it the send stays
  // in the Outbox, which the last check notices.
  const subject = `Live proof ${Date.now()}`
  await app.press('id:compose')
  await app.waitFor('id:composer')
  await app.type('id:composer-to', 'bob@example.test')
  await app.type('id:composer-subject', subject)
  await app.type('id:composer-body', 'Disposable send proof.')
  await app.press('id:composer-send')
  await app.waitFor('text:Sending to bob@example.test', { timeout: 10_000 })
  await app.press('id:mailbox-outbox')
  await app.waitFor('text:Outbox is empty', { timeout: 60_000 })

  await fromAccountMenu(app, 'sign-out')
  await app.waitFor('id:signin', { timeout: 10_000 })
  // The send waits out its Undo window, then the Outbox worker submits it.
}, 120_000)

live('creates, edits and deletes an event and a contact, and issues an MCP token (DAV fixture)', async () => {
  const app = await openLive()
  await signIn(app)
  await app.press('id:nav-calendar')
  // The backend owner's writable DAV fixture, connected as Nextcloud in Settings (NOTES.md, "Live stack").
  const groupware = await app.waitFor('id:calendar-new', { timeout: 10_000 }).then(() => true, () => false)
  if (!groupware) {
    console.log('skipped: no writable calendar; connect the DAV fixture first')
    await fromAccountMenu(app, 'sign-out')
    return
  }
  const stamp = Date.now()
  const title = `Live event ${stamp}`
  await app.press('id:calendar-new')
  await app.waitFor('id:event-dialog')
  await app.type('id:event-title', title)
  await app.press('id:event-save')
  await app.waitFor('text:Event created', { timeout: 15_000 })
  await app.waitFor(`text:${title} >> nth=0`)
  await app.press(`text:${title} >> nth=0`)
  await app.waitFor('id:event-card')
  await app.press('text:Edit')
  await app.waitFor('text:Edit event')
  await app.clear('id:event-title')
  await app.type('id:event-title', `${title} edited`)
  await app.press('id:event-save')
  await app.waitFor('text:Event updated', { timeout: 15_000 })
  await app.press(`text:${title} edited >> nth=0`)
  await app.press('label:Open event')
  await app.waitFor('id:event-delete')
  await app.press('id:event-delete')
  await app.press('id:confirm-delete')
  await app.waitFor('text:Event deleted', { timeout: 15_000 })
  await app.waitUntil(() => !app.texts().some(text => text.includes(title)))

  await app.press('id:nav-contacts')
  await app.waitFor('id:new-contact', { timeout: 10_000 })
  await app.press('id:new-contact')
  await app.waitFor('id:first-name')
  await app.type('id:first-name', 'Live')
  await app.type('id:last-name', `Person${stamp}`)
  await app.type('id:field-email', `live-${stamp}@example.test`)
  await app.press('id:save-contact')
  await app.waitFor('text:Contact created', { timeout: 15_000 })
  await app.waitFor('id:edit-contact')
  await app.press('id:edit-contact')
  await app.waitFor('id:company')
  await app.type('id:company', 'Example Studio')
  await app.press('id:save-contact')
  await app.waitFor('text:Contact updated', { timeout: 15_000 })
  await app.waitFor('text:Example Studio')
  await app.press('id:delete-contact')
  await app.press('id:confirm-delete')
  await app.waitFor('text:Contact deleted', { timeout: 15_000 })
  await app.waitUntil(() => !app.texts().some(text => text.includes(`Person${stamp}`)))

  await fromAccountMenu(app, 'mcp')
  await app.waitFor('id:token-create', { timeout: 10_000 })
  await app.press('id:token-create')
  await app.waitFor('id:token-value', { timeout: 10_000 })
  await app.waitFor('id:token-active')
  await app.press('label:Revoke personal token')
  await app.press('id:token-revoke-confirm')
  await app.waitFor('id:token-none', { timeout: 10_000 })

  await fromAccountMenu(app, 'sign-out')
  await app.waitFor('id:signin', { timeout: 10_000 })
}, 120_000)

live('loads card thumbnails with the session on a native host (cards fixture)', async () => {
  const app = await openLive()
  await signIn(app)
  await app.waitFor('id:cards-list', { timeout: 10_000 })
  // The strip sits a few screens down the list; the list renders the rows near its viewport.
  for (let step = 0; step < 12 && !app.shows('text:Synthetic photo strip'); step++) await app.scroll('id:cards-list', 400)
  if (!app.shows('text:Synthetic photo strip')) {
    console.log('skipped: the stack runs no `cards` fixture')
    await fromAccountMenu(app, 'sign-out')
    return
  }
  await app.waitUntil(() => app.count('id:photo-image') >= 3 || app.count('id:photo-failed') > 0, { timeout: 15_000 })
  expect(app.count('id:photo-failed')).toBe(0)
  await fromAccountMenu(app, 'sign-out')
})
