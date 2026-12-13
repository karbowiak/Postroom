import { expect, test } from 'nsh/test'
import { fixtureResetTokens, fixtureSetupCode, fixtureTotpCode } from '../fixtures/auth'
import { fromAccountMenu, openAt } from './helpers'
import type { App } from './helpers'

// The fixture account (fixtures/settings.ts): synthetic, made-up password.
const email = 'alex@postroom.example'
const password = 'correct horse battery staple'

const openSignIn = (signInMode: 'default' | 'server' | 'two-step' = 'default', width = 1440, height = 900) =>
  openAt('./FixtureApp.tsx', 'id:signin', { width, height, platform: 'macos', host: { params: { signIn: signInMode } } })

async function signIn(app: App, pass = password) {
  await app.clear('id:signin-email')
  await app.type('id:signin-email', email)
  await app.type('id:signin-password', pass)
  await app.press('id:signin-submit')
}

test('signs in with a password and opens the workspace', async () => {
  const app = await openSignIn()
  expect(app.texts()).toContain('Welcome back.')
  await signIn(app)
  await app.waitFor('id:nav-mail')
  expect(app.count('id:signin')).toBe(0)
})

test('the passkey button shows only where the host has WebAuthn, and reports a server without passkeys', async () => {
  const app = await openSignIn()
  // Headless and the native hosts have no WebAuthn; a browser does.
  if (app.count('id:signin-passkey') === 0) return
  await app.press('id:signin-passkey')
  await app.waitFor('id:signin-error')
  expect(app.texts()).toContain('Passkeys require a hostname in POSTROOM_PUBLIC_URL. Use localhost for local development.')
})

test('Return in the password field submits', async () => {
  const app = await openSignIn()
  await app.type('id:signin-email', email)
  await app.type('id:signin-password', password)
  await app.submit('id:signin-password')
  await app.waitFor('id:nav-mail')
})

test('a wrong password shows the server\'s error as an alert and stays on Sign in', async () => {
  const app = await openSignIn()
  await signIn(app, 'not the password at all')
  await app.waitFor('id:signin-error')
  expect(app.texts()).toContain('Email or password is not correct.')
  expect(app.accessibility('id:signin-error')?.role).toBe('alert')
  expect(app.count('id:nav-mail')).toBe(0)
})

test('too many wrong passwords are rate limited', async () => {
  const app = await openSignIn()
  await app.type('id:signin-email', email)
  for (let attempt = 0; attempt < 6; attempt++) {
    await app.clear('id:signin-password')
    await app.type('id:signin-password', 'wrong password ' + attempt)
    await app.press('id:signin-submit')
    await app.waitFor('id:signin-error')
    await app.wait(50)
  }
  expect(app.texts()).toContain('Too many attempts. Try again later.')
})

test('two-step sign-in asks for a code, refuses a wrong one, and takes an authenticator or recovery code', async () => {
  const app = await openSignIn('two-step')
  await signIn(app)
  await app.waitFor('id:signin-code')
  expect(app.texts()).toContain('One more step.')
  await app.type('id:signin-code', '000000')
  await app.press('id:signin-submit')
  await app.waitFor('id:signin-error')
  expect(app.texts()).toContain('That code did not match. Try the current one.')
  await app.type('id:signin-code', fixtureTotpCode)
  await app.submit('id:signin-code')
  await app.waitFor('id:nav-mail')
})

test('Forgot password takes a reset link and sets a new password', async () => {
  const app = await openSignIn()
  await app.press('id:signin-forgot')
  await app.waitFor('id:signin-reset-link')
  await app.type('id:signin-reset-link', 'https://postroom.example.test/login?reset=expired-token')
  await app.press('id:signin-submit')
  await app.waitFor('id:signin-error')
  await app.clear('id:signin-reset-link')
  await app.type('id:signin-reset-link', 'https://postroom.example.test/login?reset=' + fixtureResetTokens.valid)
  await app.press('id:signin-submit')
  await app.waitFor('id:signin-confirm')
  expect(app.value('id:signin-email')).toBe(email)
  // The account keeps its passkeys after the reset, so 8 characters are enough.
  expect(app.texts()).toContain('At least 8 characters, and not a common password. A passphrase works well.')
  await app.type('id:signin-password', 'a brand new passphrase')
  await app.type('id:signin-confirm', 'a different passphrase')
  await app.press('id:signin-submit')
  await app.waitFor('text:The passwords differ.')
  await app.clear('id:signin-confirm')
  await app.type('id:signin-confirm', 'a brand new passphrase')
  await app.press('id:signin-submit')
  await app.waitFor('text:Password set. Sign in with it now.')
  // The old password no longer works; the new one does.
  await signIn(app)
  await app.waitFor('text:Email or password is not correct.')
  await app.clear('id:signin-password')
  await app.type('id:signin-password', 'a brand new passphrase')
  await app.press('id:signin-submit')
  await app.waitFor('id:nav-mail')
})

test('open sign-up creates an account', async () => {
  const app = await openSignIn()
  await app.press('id:signin-register')
  await app.waitFor('id:signin-name')
  await app.type('id:signin-name', 'Casey Doe')
  await app.type('id:signin-email', 'casey@postroom.example')
  await app.type('id:signin-password', 'a long made-up passphrase')
  await app.press('id:signin-submit')
  await app.waitFor('id:nav-mail')
})

test('sign-up shows the password rule and the server\'s reason for a password it refuses', async () => {
  const app = await openSignIn()
  await app.press('id:signin-register')
  await app.waitFor('id:signin-name')
  // A new account has no second factor yet.
  expect(app.texts()).toContain('At least 15 characters, and not a common password. A passphrase works well.')
  await app.type('id:signin-email', 'casey@postroom.example')
  await app.type('id:signin-password', 'too short')
  await app.press('id:signin-submit')
  await app.waitFor('text:Use a password with at least 15 characters.')
  await app.clear('id:signin-password')
  await app.type('id:signin-password', '1234567890QWERTYUIOP')
  await app.press('id:signin-submit')
  await app.waitFor('text:This password is on a list of common passwords. Choose another.')
  expect(app.count('id:nav-mail')).toBe(0)
  await app.clear('id:signin-password')
  await app.type('id:signin-password', 'a long made-up passphrase')
  await app.press('id:signin-submit')
  await app.waitFor('id:nav-mail')
})

test('a new server takes its first administrator only with the setup code from its log', async () => {
  const app = await openAt('./FixtureApp.tsx', 'id:signin', { width: 1440, height: 900, platform: 'macos', host: { params: { signIn: 'setup' } } })
  await app.waitFor('id:signin-setup-code')
  expect(app.texts()).toContain('Welcome to Postroom.')
  await app.type('id:signin-name', 'Casey Doe')
  await app.type('id:signin-email', 'casey@postroom.example')
  await app.type('id:signin-password', 'a long made-up passphrase')
  await app.type('id:signin-setup-code', 'NOT-THE-CODE')
  await app.press('id:signin-submit')
  await app.waitFor('id:signin-error')
  expect(app.texts().some(text => text.includes('setup code from the server'))).toBe(true)
  // Case and separators do not matter.
  await app.clear('id:signin-setup-code')
  await app.type('id:signin-setup-code', fixtureSetupCode.toLowerCase().replace(/-/g, ' '))
  await app.press('id:signin-submit')
  await app.waitFor('id:nav-mail')
})

test('the setup code is asked only of a new server', async () => {
  const app = await openSignIn()
  await app.press('id:signin-register')
  await app.waitFor('id:signin-name')
  expect(app.shows('id:signin-setup-code')).toBe(false)
})

test('signing out posts logout and returns to Sign in', async () => {
  const app = await openSignIn()
  await signIn(app)
  await app.waitFor('id:account-menu')
  await fromAccountMenu(app, 'sign-out')
  await app.waitFor('id:signin')
  expect(app.texts()).toContain('You signed out.')
  expect(app.count('id:nav-mail')).toBe(0)
  // Signing in again builds a fresh workspace.
  await signIn(app)
  await app.waitFor('id:nav-mail')
})

test('a 401 mid-session returns to Sign in', async () => {
  const app = await openSignIn()
  await signIn(app)
  await app.waitFor('id:nav-contacts')
  await app.press('id:fixture-end-session')
  await app.press('id:nav-contacts')
  await app.waitFor('id:signin')
  expect(app.texts()).toContain('Your session ended. Sign in again to keep working.')
})

test('a native host in API mode asks for the server first and keeps it', async () => {
  const app = await openSignIn('server')
  await app.waitFor('id:signin-server')
  expect(app.texts()).toContain('Connect to Postroom.')
  await app.type('id:signin-server', 'http://mail.example.com')
  await app.press('id:signin-submit')
  await app.waitFor('id:signin-error')
  // A mail server's own site at the address: the server step says so and keeps asking.
  await app.clear('id:signin-server')
  await app.type('id:signin-server', 'mail.provider.test')
  await app.press('id:signin-submit')
  await app.waitFor('text:No Postroom server answers at mail.provider.test. Enter the address you open Postroom at in a browser, not your mail server\'s.')
  expect(app.shows('id:signin-email')).toBe(false)
  expect(app.storage()['postroom.server']).toBe(undefined)
  await app.clear('id:signin-server')
  await app.type('id:signin-server', 'mail.example.test')
  await app.press('id:signin-submit')
  await app.waitFor('id:signin-email')
  expect(app.texts()).toContain('mail.example.test')
  expect(app.storage()['postroom.server']).toBe('https://mail.example.test')
})

test('phone layout fills the screen and labels its fields', async () => {
  const app = await openAt('./FixtureApp.tsx', 'id:signin-email', {
    width: 390, height: 844, safeArea: { top: 47, bottom: 34, left: 0, right: 0 }, host: { params: { signIn: 'default' } },
  })
  expect(app.accessibility('id:signin-email')?.label).toBe('Email')
  expect(app.accessibility('id:signin-password')?.label).toBe('Password')
  const form = app.layout('id:signin-heading')
  expect((form?.y ?? 0) > 47).toBe(true)
})
