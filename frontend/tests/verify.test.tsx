// "Confirm it's you": a sensitive change that the server refuses for want of a recent proof of
// identity opens the dialog, verifies, and goes again. Over fixture data whose session proved who
// the user is more than ten minutes ago (`unverified`).
import { expect, test } from 'nsh/test'
import { fixtureRecoveryCode, fixtureTotpCode } from '../fixtures/auth'
import { openAt } from './helpers'

const password = 'correct horse battery staple'

const open = (initialPath: string, ready: string, params: Record<string, unknown> = {}) =>
  openAt('./FixtureApp.tsx', ready, { width: 1440, height: 900, host: { params: { initialPath, unverified: true, ...params } } })

test('setting up two-step sign-in asks for the password, refuses a wrong one, then goes on', async () => {
  const app = await open('/settings/security', 'id:totp-setup', { totpOff: true })
  await app.press('id:totp-setup')
  await app.waitFor('id:verify-dialog')
  expect(app.texts()).toContain('Confirm it\'s you')
  // Without two-step sign-in, the password is enough.
  expect(app.shows('id:verify-code')).toBe(false)
  expect(app.shows('id:totp-qr-code')).toBe(false)
  await app.press('id:verify-submit')
  await app.waitFor('text:Enter your password.')
  await app.type('id:verify-password', 'not the password')
  await app.press('id:verify-submit')
  await app.waitFor('id:verify-error')
  expect(app.texts()).toContain('Your password is not correct.')
  await app.clear('id:verify-password')
  await app.type('id:verify-password', password)
  await app.submit('id:verify-password')
  // The setup goes again on its own once the server took the proof.
  await app.waitFor('id:totp-qr-code')
  await app.waitFor('id:verify-dialog', { state: 'gone' })
  // The proof holds for the next change: turning it on does not ask again.
  await app.type('id:totp-code', '123456')
  await app.press('id:totp-enable')
  await app.waitFor('text:Save your recovery codes')
  expect(app.shows('id:verify-dialog')).toBe(false)
})

test('with two-step sign-in on, a new MCP token needs the password and a code', async () => {
  const app = await open('/connect', 'id:mcp-tools')
  await app.waitFor('id:token-create')
  await app.press('id:token-create')
  await app.waitFor('id:verify-code')
  await app.type('id:verify-password', password)
  await app.press('id:verify-submit')
  await app.waitFor('text:Enter the code from your authenticator app, or a recovery code.')
  await app.type('id:verify-code', '000000')
  await app.press('id:verify-submit')
  await app.waitFor('text:That code did not match. Try the current one.')
  // A wrong code clears the field, the password stays.
  expect(app.value('id:verify-code')).toBe('')
  await app.type('id:verify-code', fixtureTotpCode)
  await app.press('id:verify-submit')
  await app.waitFor('id:token-value')
  expect(app.value('id:token-value')).toContain('prt_synthetic_')
})

test('a recovery code confirms too, and passkeys are offered where the host has WebAuthn', async () => {
  const app = await open('/settings/security', 'id:security-passkeys', { passkeys: true })
  await app.press('label:Remove Security key')
  await app.waitFor('id:verify-dialog')
  // The account has passkeys; the fixture server has no hostname for them, and says so.
  await app.press('id:verify-passkey')
  await app.waitFor('text:Passkeys require a hostname in POSTROOM_PUBLIC_URL. Use localhost for local development.')
  await app.type('id:verify-password', password)
  await app.type('id:verify-code', fixtureRecoveryCode)
  await app.press('id:verify-submit')
  await app.waitUntil(() => !app.texts().includes('Security key'))
  expect(app.texts()).toContain('Studio laptop')
})

test('cancelling leaves an administrator\'s change undone, with the server\'s reason', async () => {
  const app = await open('/settings/users', 'id:admin-user-3')
  await app.press('id:admin-user-menu-3')
  await app.press('text:Create reset link…')
  await app.waitFor('id:admin-reset')
  await app.press('id:admin-reset-create')
  await app.waitFor('id:verify-dialog')
  await app.press('id:verify-cancel')
  await app.waitFor('id:verify-dialog', { state: 'gone' })
  await app.waitFor('id:users-error')
  expect(app.texts()).toContain('Confirm it\'s you to make this change.')
  expect(app.shows('id:admin-link-url')).toBe(false)
  // Asked again, the user confirms and the link appears.
  await app.press('id:admin-reset-create')
  await app.waitFor('id:verify-dialog')
  await app.type('id:verify-password', password)
  await app.type('id:verify-code', fixtureTotpCode)
  await app.press('id:verify-submit')
  await app.waitFor('id:admin-link-url')
})

test('turning off two-step sign-in asks first, then confirms who you are', async () => {
  const app = await open('/settings/security', 'id:totp-off')
  await app.press('id:totp-off')
  await app.waitFor('id:totp-confirm')
  expect(app.texts()).toContain('Turn off two-step sign-in?')
  await app.press('id:totp-confirm-submit')
  await app.waitFor('id:verify-dialog')
  expect(app.shows('id:totp-confirm')).toBe(false)
  await app.type('id:verify-password', password)
  await app.type('id:verify-code', fixtureTotpCode)
  await app.press('id:verify-submit')
  await app.waitFor('text:Two-step sign-in turned off')
  await app.waitFor('id:totp-setup')
})

test('a change that hands over nothing goes through without asking', async () => {
  const app = await open('/connect', 'id:mcp-tools')
  await app.waitFor('text:Ready')
  // Turning MCP access off needs no proof; turning it back on does.
  await app.press('id:mcp-access-switch')
  await app.waitFor('text:Access off')
  expect(app.shows('id:verify-dialog')).toBe(false)
  await app.press('id:mcp-access-switch')
  await app.waitFor('id:verify-dialog')
  await app.type('id:verify-password', password)
  await app.type('id:verify-code', fixtureTotpCode)
  await app.press('id:verify-submit')
  await app.waitFor('text:Ready')
})
