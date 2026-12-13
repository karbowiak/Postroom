// Settings saved through the API: appearance, the reading delay, in-place DAV edits and SMTP
// edits that keep the saved password. SettingsReload.tsx starts a fresh workspace over the same
// fixture store, so a check after `reload` reads what the API kept, not what the screen held.
import { expect, test } from 'nsh/test'
import { connect } from '../connect'
import { openAt, selected } from './helpers'

const openReload = (width = 1440, height = 900) => openAt('./SettingsReload.tsx', 'id:settings-page', { width, height })

test('appearance is saved to the account and kept after a reload', async () => {
  const app = await openReload()
  await app.waitFor('id:settings-section-appearance')
  await app.waitFor('text:Changes apply instantly')
  expect(selected(app, 'id:accent-scheme')).toBe(true)
  await app.press('id:accent-rose')
  await app.waitFor('text:Saving…')
  await app.waitFor('text:Saved to your account')
  await app.press('id:reduce-motion')
  await app.waitFor('text:Saved to your account')

  await app.press('id:reload')
  await app.waitFor('text:reload 1')
  await app.waitFor('id:settings-section-appearance')
  // A fresh workspace starts from GET /api/settings/appearance.
  await app.waitUntil(() => selected(app, 'id:accent-rose'))
  expect(selected(app, 'id:accent-scheme')).toBe(false)
  expect(app.accessibility('id:reduce-motion')?.checked).toBe('true')
  expect(app.texts()).toContain('Changes apply instantly')

  // Reset saves the defaults, which also survive a reload.
  await app.press('id:appearance-reset')
  await app.waitFor('text:Saved to your account')
  await app.press('id:reload')
  await app.waitFor('text:reload 2')
  await app.waitFor('id:settings-section-appearance')
  await app.waitUntil(() => selected(app, 'id:accent-scheme'))
  expect(app.accessibility('id:reduce-motion')?.checked).toBe('false')
})

test('the mark-as-read delay round-trips through the API', async () => {
  const app = await openReload()
  await app.press('id:reload-mail')
  await app.waitFor('id:mark-read-delay')
  await app.waitFor('text:After 3 seconds')
  expect(app.texts()).toContain('Mark a message as read')
  await app.press('id:mark-read-delay')
  await app.press('text:Never automatically')
  await app.waitFor('text:Saved')
  await app.press('id:reload')
  await app.waitFor('id:mark-read-delay')
  await app.waitFor('text:Never automatically')

  await app.press('id:mark-read-delay')
  await app.press('text:After 10 seconds')
  await app.waitFor('text:Saved')
  await app.press('id:reload')
  await app.waitFor('id:mark-read-delay')
  await app.waitFor('text:After 10 seconds')
})

test('edits a standalone DAV service in place, keeping its ID and the saved password', async () => {
  const app = await openReload()
  await app.press('id:reload-accounts')
  await app.waitFor('id:account-dav-13')
  await app.press('id:edit-dav-caldav-13')
  await app.waitFor('id:dav-form-caldav-13')
  // The saved login fills the form; the password may stay blank for the same server and username.
  await app.waitUntil(() => app.value('id:dav-form-user') === 'alex.morgan')
  expect(app.texts()).toContain('Leave blank to keep the saved password.')
  await app.clear('id:dav-form-label')
  await app.type('id:dav-form-label', 'Studio calendars')
  await app.press('id:dav-form-save')
  await app.waitFor('text:Account saved')
  // The same card (dav-13), renamed: no reconnect under a new ID.
  await app.waitFor('label:Studio calendars')
  expect(app.shows('id:account-dav-13')).toBe(true)
  expect(app.count('id:dav-form-caldav-13')).toBe(0)

  // A new username needs the password.
  await app.press('id:edit-dav-caldav-13')
  await app.waitUntil(() => app.value('id:dav-form-user') === 'alex.morgan')
  await app.clear('id:dav-form-user')
  await app.type('id:dav-form-user', 'studio')
  await app.waitFor('text:Enter the password for the new server or username.')
  await app.press('id:dav-form-save')
  await app.waitFor('id:form-error')
  await app.type('id:dav-form-password', 'synthetic-password')
  await app.press('id:dav-form-save')
  await app.waitFor('text:Account saved')

  await app.press('id:reload')
  await app.waitFor('id:account-dav-13')
  await app.press('id:edit-dav-caldav-13')
  await app.waitUntil(() => app.value('id:dav-form-user') === 'studio')
  expect(app.value('id:dav-form-label')).toBe('Studio calendars')
})

test('edits a Nextcloud account in place without the password', async () => {
  const app = await openReload()
  await app.press('id:reload-accounts')
  await app.waitFor('id:account-nextcloud-10')
  await app.press('id:edit-dav-nextcloud-10')
  await app.waitUntil(() => app.value('id:dav-form-user') === 'alex')
  await app.clear('id:dav-form-label')
  await app.type('id:dav-form-label', 'Family cloud')
  await app.press('id:dav-form-save')
  await app.waitFor('text:Account saved')
  await app.waitFor('id:account-nextcloud-10')
  await app.waitFor('label:Family cloud')
})

test('the fixture API enforces the password rules on account edits', async () => {
  const { api } = connect({ mode: 'fixtures' })
  const statusOf = (p: Promise<unknown>) => p.then(() => 200, (error: { status?: number } | null) => error?.status ?? 'error')
  const saved = await api.put('/api/accounts/{id}', {
    params: { id: 13 },
    body: { type: 'caldav', label: 'Office', url: 'https://calendar.atlas.example/dav', username: 'alex.morgan' },
  })
  expect(saved.id).toBe(13)
  expect(await statusOf(api.put('/api/accounts/{id}', {
    params: { id: 13 },
    body: { type: 'caldav', label: 'Office', url: 'https://calendar.atlas.example/dav2', username: 'alex.morgan' },
  }))).toBe(400)
  const mailInput = {
    type: 'mail' as const,
    label: 'Personal',
    email: 'alex@fieldnotes.example',
    keywordMirroring: true,
    imap: { host: 'imap.fieldnotes.example', port: 993, security: 'tls' as const, username: 'alex@fieldnotes.example' },
    smtp: { host: 'smtp.fieldnotes.example', port: 465, security: 'tls' as const, username: 'alex@fieldnotes.example' },
  }
  expect(await statusOf(api.put('/api/accounts/{id}', { params: { id: 1 }, body: mailInput }))).toBe(200)
  expect(await statusOf(api.put('/api/accounts/{id}', {
    params: { id: 1 },
    body: { ...mailInput, smtp: { ...mailInput.smtp, port: 587, security: 'starttls' as const } },
  }))).toBe(422)
  expect(await statusOf(api.put('/api/accounts/{id}', {
    params: { id: 1 },
    body: { ...mailInput, smtp: { ...mailInput.smtp, password: null } },
  }))).toBe(400)
})

test('saves SMTP changes without the password when the login stays the same', async () => {
  const app = await openReload()
  await app.press('id:reload-accounts')
  await app.waitFor('id:account-mail-1')
  await app.press('id:edit-mail-1')
  await app.waitFor('id:mail-form-1')
  await app.waitUntil(() => app.value('id:mail-form-smtp') === 'smtp.fieldnotes.example')
  // A name change and an unchanged outgoing server: no password anywhere.
  await app.clear('id:mail-form-label')
  await app.type('id:mail-form-label', 'Field notes')
  await app.press('id:mail-form-save')
  await app.waitFor('text:Mailbox saved')

  // A new outgoing server needs the password.
  await app.press('id:edit-mail-1')
  await app.waitUntil(() => app.value('id:mail-form-smtp') === 'smtp.fieldnotes.example')
  await app.clear('id:mail-form-smtp')
  await app.type('id:mail-form-smtp', 'mail.fieldnotes.example')
  await app.press('id:mail-form-save')
  await app.waitFor('text:Enter the mailbox password to change the outgoing server.')
})
