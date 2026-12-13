// Settings: Profile, Security, Notifications and Administration sections over fixture data.
import { expect, test } from 'nsh/test'
import { openAt } from './helpers'

async function openSection(section: string, width = 1440, height = 900) {
  const app = await openAt('./FixtureApp.tsx', 'id:settings-nav-' + section, { width, height, host: { params: { initialPath: '/settings' } } })
  await app.press('id:settings-nav-' + section)
  await app.waitFor('id:settings-section-' + section)
  return app
}

test('saves the profile name after a pause and keeps it', async () => {
  const app = await openSection('profile')
  await app.waitUntil(() => app.value('id:profile-name') === 'Alex Morgan')
  await app.clear('id:profile-name')
  await app.type('id:profile-name', 'Alex R. Morgan')
  await app.waitFor('text:Saved')
  await app.press('id:settings-nav-security')
  await app.waitFor('id:settings-section-security')
  await app.press('id:settings-nav-profile')
  await app.waitUntil(() => app.value('id:profile-name') === 'Alex R. Morgan')
})

test('changes the sign-in email with the password', async () => {
  const app = await openSection('profile')
  await app.waitFor('id:profile-email-change')
  await app.press('id:profile-email-change')
  await app.clear('id:profile-new-email')
  await app.type('id:profile-new-email', 'alex.morgan@postroom.example')
  await app.type('id:profile-email-password', 'not it')
  await app.press('id:profile-email-save')
  await app.waitFor('text:That password is not correct.')
  await app.clear('id:profile-email-password')
  await app.type('id:profile-email-password', 'correct horse battery staple')
  await app.press('id:profile-email-save')
  await app.waitFor('text:Email changed')
  await app.waitFor('text:alex.morgan@postroom.example')
})

test('signs out another session and the rest', async () => {
  const app = await openSection('security')
  await app.waitFor('id:session-session-3')
  expect(app.texts()).toContain('Firefox on Linux')
  await app.press('id:session-end-session-3')
  await app.waitFor('id:session-session-3', { state: 'gone' })
  await app.press('id:sessions-end-others')
  await app.waitFor('text:Signed out 1 other session')
  expect(app.shows('id:session-session-2')).toBe(false)
  expect(app.shows('id:session-session-1')).toBe(true)
})

test('rejects mismatched passwords and changes the password', async () => {
  const app = await openSection('security')
  await app.waitFor('id:password-current')
  await app.type('id:password-current', 'correct horse battery staple')
  await app.type('id:password-new', 'a longer passphrase')
  await app.type('id:password-repeat', 'a longer passphrasf')
  await app.waitFor('text:The passwords differ.')
  expect(app.enabled('id:password-save')).toBe(false)
  await app.clear('id:password-repeat')
  await app.type('id:password-repeat', 'a longer passphrase')
  await app.press('id:password-save')
  await app.waitFor('text:Password changed')
})

test('the password rule follows the second factors, and a refused password shows the server\'s reason', async () => {
  const app = await openSection('security')
  await app.waitFor('id:password-current')
  // Two-step sign-in and passkeys are on, so 8 characters are enough.
  await app.waitFor('text:At least 8 characters, and not a common password. A passphrase works well.')
  await app.type('id:password-current', 'correct horse battery staple')
  await app.type('id:password-new', 'Password1')
  await app.type('id:password-repeat', 'Password1')
  await app.press('id:password-save')
  await app.waitFor('id:security-error')
  expect(app.texts()).toContain('This password is on a list of common passwords. Choose another.')
})

test('enables a disabled user and creates an invite', async () => {
  const app = await openSection('users')
  await app.waitFor('id:admin-user-3')
  expect(app.texts()).toContain('Disabled')
  await app.press('id:admin-user-menu-3')
  await app.press('text:Enable')
  await app.waitUntil(() => !app.texts().includes('Disabled'))
  await app.type('id:invite-email', 'casey@postroom.example')
  await app.press('id:invite-create')
  await app.waitFor('id:admin-link-url')
  await app.waitFor('text:casey@postroom.example')
  await app.press('id:settings-nav-audit')
  await app.waitFor('id:audit-log')
  await app.waitFor('text:alex@postroom.example enabled sam@postroom.example')
})

test('a reset link disconnects the user\'s apps unless the administrator unticks it', async () => {
  const app = await openSection('users')
  await app.waitFor('id:admin-user-3')
  await app.press('id:admin-user-menu-3')
  await app.press('text:Create reset link…')
  await app.waitFor('id:admin-reset')
  expect(app.texts().some(text => text.includes('signs them out of every browser and app session'))).toBe(true)
  expect(app.accessibility('id:admin-reset-revoke')?.checked).toBe('true')
  await app.press('id:admin-reset-create')
  await app.waitFor('id:admin-link-url')
})

test('removes a notification device after confirming', async () => {
  const app = await openSection('notifications')
  await app.waitFor('id:device-device-2')
  await app.press('id:device-test-device-2')
  await app.waitFor('text:Test sent. Check that device.')
  await app.press('id:device-remove-device-2')
  await app.waitFor('text:Remove this device?')
  await app.press('id:device-remove-confirm-device-2')
  await app.waitFor('id:device-device-2', { state: 'gone' })
})

test('the desktop app has its own notifications and keeps running in the tray by default', async () => {
  const app = await openAt('./FixtureApp.tsx', 'id:settings-nav-notifications', { width: 1440, height: 900, platform: 'macos', host: { params: { initialPath: '/settings' } } })
  await app.press('id:settings-nav-notifications')
  await app.waitFor('id:notifications-desktop')
  for (const id of ['notify-enabled', 'notify-preview', 'notify-always', 'open-at-login', 'keep-in-tray']) expect(app.shows('id:' + id)).toBe(true)
  expect(app.accessibility('id:keep-in-tray')?.checked).toBe('true')
  await app.press('id:keep-in-tray')
  await app.waitUntil(() => app.storage()['postroom.tray'] === 'false')
  expect(app.accessibility('id:keep-in-tray')?.checked).toBe('false')
})

test('a browser turns on Web Push through the page host, without the desktop group', async () => {
  const subscription = { endpoint: 'https://push.example.test/send/xyz', expirationTime: null, keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } }
  const app = await openAt('./FixtureApp.tsx', 'id:settings-nav-notifications', {
    width: 1440, height: 900, platform: 'web',
    host: { params: { initialPath: '/settings' }, handlers: { 'push.permission': 'granted', 'push.subscribe': subscription, 'push.unsubscribe': null } },
  })
  await app.press('id:settings-nav-notifications')
  await app.waitFor('id:notify-enabled')
  expect(app.shows('id:notifications-desktop')).toBe(false)
  await app.press('id:notify-enabled')
  await app.waitFor('id:notify-test')
  expect(app.host.calls().map(call => call.name)).toContain('push.subscribe')
  await app.press('id:notify-test')
  await app.waitFor('text:Sent. It shows in a moment, even with Postroom in front.')
})

test('the Android app registers its ntfy subscription and opens a pressed notification', async () => {
  const state = { endpoint: 'https://ntfy.example.test/upAbc123?up=1', p256dh: 'B'.repeat(87), auth: 'A'.repeat(22), error: '' }
  let opened: string | null = null
  const app = await openAt('./FixtureApp.tsx', 'id:settings-nav-notifications', {
    width: 412, height: 900, platform: 'android',
    host: { params: { initialPath: '/settings' } },
    modules: {
      'postroom-native': {
        'Push.distributors': () => ['org.example.other', 'io.heckel.ntfy'],
        'Push.register': (distributor: unknown) => { if (distributor !== 'io.heckel.ntfy') throw new Error('not ntfy') },
        'Push.subscription': () => JSON.stringify(state),
        'Push.unregister': () => null,
        'Push.opened': () => { const url = opened; opened = null; return url },
      },
      nsh: { 'Notifications.permission': () => 'granted', 'Notifications.requestPermission': () => 'granted' },
    },
  })
  await app.press('id:settings-nav-notifications')
  await app.waitFor('id:notify-enabled')
  expect(app.texts().some(text => text.includes('They come through ntfy'))).toBe(true)
  await app.press('id:notify-enabled')
  await app.waitFor('id:notify-test')
  expect(app.shows('id:notifications-desktop')).toBe(false)
  // A pressed notification opens the app, which opens its message once in front.
  await app.setLifecycle('background')
  opened = '/mail/4'
  await app.setLifecycle('active')
  await app.waitFor('id:reader')
  expect(opened).toBe(null)
})

test('shows the admin system usage and about', async () => {
  const app = await openSection('system')
  await app.waitFor('id:system-usage')
  expect(app.texts()).toContain('Robin Hale')
  expect(app.texts()).toContain('3 days 4 hours')
  await app.waitFor('text:SQLite 3.49.0')
  // Server time reads as a date, not as the raw timestamp.
  expect(app.texts().some(text => /\d{4}-\d{2}-\d{2}T/.test(text))).toBe(false)
  await app.press('id:settings-nav-about')
  await app.waitFor('text:Version 0.1.0-fixture')
})

test('System shows the backups, and Back up now starts one that the audit log records', async () => {
  const app = await openSection('system')
  await app.waitFor('id:system-backups')
  expect(app.texts()).toContain('age · 1 recipient')
  expect(app.texts()).toContain('Every 24 hours · keeps 7')
  expect(app.texts().some(text => text.includes('S3 s3://postroom-backups/nightly'))).toBe(true)
  expect(app.texts().some(text => text.includes('Could not upload the archive to S3: S3 returned HTTP 503'))).toBe(true)
  // That failure came before the last success, so it is no longer an error.
  expect(app.shows('id:backup-failed')).toBe(false)
  await app.press('id:backup-now')
  await app.waitFor('text:Backup started')
  await app.waitUntil(() => app.texts().some(text => text.startsWith('just now · ')))
  await app.press('id:settings-nav-audit')
  await app.waitFor('id:audit-log')
  await app.waitFor('text:alex@postroom.example started a backup')
})

test('Profile shows what the account stores, by kind', async () => {
  const app = await openSection('profile')
  await app.waitFor('id:storage-mail')
  expect(app.texts()).toContain('135 MB')
  expect(app.texts()).toContain('Semantic vectors')
  expect(app.texts()).not.toContain('Estimated account usage is not reported by this server yet.')
})

test('authenticator setup shows the QR code from the setup response', async () => {
  const app = await openAt('./FixtureApp.tsx', 'id:totp-setup', { width: 1440, height: 900, host: { params: { initialPath: '/settings/security', totpOff: true } } })
  await app.press('id:totp-setup')
  await app.waitFor('id:totp-qr-code')
  expect(app.texts()).not.toContain('Enter the key by hand')
  expect(app.texts()).toContain('JBSW Y3DP EHPK 3PXP FIXT URE')
})

test('About keeps a last feature alone on its row at the column width', async () => {
  const app = await openSection('about')
  await app.waitFor('id:about-features')
  const first = app.layout('id:about-feature-Mail')!
  const last = app.layout('id:about-feature-MCP server')!
  expect(Math.abs(last.width - first.width)).toBeLessThan(2)
})
