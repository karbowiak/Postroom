/**
 * A clean install, end to end, through the real interface: the first visitor creates the
 * administrator, invites someone, that person signs up and then recovers a forgotten password
 * through an admin reset link.
 *
 * It provisions a throwaway database, starts a built server against it on its own port, and
 * removes both afterwards. Build first (`bun run build`), or pass `--server=<path to index.mjs>`.
 * Needs DATABASE_ADMIN_URL and POSTROOM_DATABASE_PASSWORD, like the tests.
 */
import 'dotenv/config'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { SQL } from 'bun'
import { chromium, type Browser, type Page } from 'playwright-core'
import { chromiumExecutable } from './lib/chromium'
import { provisionDatabase } from './lib/provision-postgres'

const serverPath = resolve(
  process.argv.find(arg => arg.startsWith('--server='))?.slice(9) || '.output/server/index.mjs',
)
const port = 3000 + Math.floor(Math.random() * 900) + 100
const base = `http://localhost:${port}`
const adminUrl = process.env.DATABASE_ADMIN_URL
const appPassword = process.env.POSTROOM_DATABASE_PASSWORD
if (!adminUrl || !appPassword) {
  throw new Error('DATABASE_ADMIN_URL and POSTROOM_DATABASE_PASSWORD are required')
}

const name = 'postroom_firstrun_' + randomBytes(6).toString('hex')
const directory = mkdtempSync(join(tmpdir(), 'postroom-first-run-'))
const admin = new SQL(adminUrl, { max: 1 })
let server: ReturnType<typeof spawn> | undefined
let browser: Browser | undefined
const log: string[] = []

function step(text: string) {
  console.log(`✓ ${text}`)
}
async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${base}/api/auth/options`)).ok) return
    } catch {
      /* not listening yet */
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`Server did not start:\n${log.join('')}`)
}
async function fill(page: Page, label: string, value: string) {
  await page.getByLabel(label, { exact: true }).fill(value)
}
const adminEmail = 'first-admin@example.test'
const adminPassword = 'first admin passphrase'
const memberEmail = 'invited-member@example.test'

try {
  await provisionDatabase(adminUrl, appPassword)
  await admin.unsafe(`CREATE DATABASE ${name} OWNER postroom_app`)
  const target = new URL(adminUrl)
  target.pathname = '/' + name
  await provisionDatabase(target.href, appPassword)
  const appUrl = new URL(target)
  appUrl.username = 'postroom_app'
  appUrl.password = appPassword

  server = spawn('bun', [serverPath], {
    cwd: directory,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PORT: String(port),
      HOST: '127.0.0.1',
      PUBLIC_URL: base,
      DATABASE_URL: appUrl.href,
      DATA_DIR: directory,
      POSTROOM_MASTER_KEY: randomBytes(32).toString('hex'),
      POSTROOM_BACKGROUND_TASKS: 'false',
      SYNC_ON_START: 'false',
    },
  })
  server.stdout?.on('data', chunk => log.push(String(chunk)))
  server.stderr?.on('data', chunk => log.push(String(chunk)))
  await waitForServer()
  step(`server on ${base} with an empty database`)

  browser = await chromium.launch({ executablePath: chromiumExecutable() })
  const first = await (await browser.newContext()).newPage()
  await first.goto(`${base}/mail/inbox`)
  await first.waitForURL(/\/login/)
  await first.getByText('Welcome to Postroom.').waitFor()
  assert.equal(await first.getByText('Sign in with your mailbox instead').count(), 0)
  step('a clean install opens first-run setup')

  await fill(first, 'Name', 'First Admin')
  await fill(first, 'Email', adminEmail)
  await fill(first, 'Password', adminPassword)
  await first.getByRole('button', { name: 'Create account' }).click()
  await first.waitForURL(/\/mail/)
  await first.getByText('Connect your mailbox to start indexing your mail.').waitFor()
  step('the first account is created, signed in and asked to connect a mailbox')

  // Exercise the browser and server WebAuthn packages together without a physical device.
  const authenticator = await first.context().newCDPSession(first)
  await authenticator.send('WebAuthn.enable')
  await authenticator.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  await first.goto(`${base}/settings/security`)
  await fill(first, 'Name (optional)', 'Test passkey')
  await first.getByRole('button', { name: 'Add a passkey', exact: true }).click()
  await first.getByText('Passkey added', { exact: true }).waitFor()
  await first.goto(`${base}/settings/sessions`)
  await first
    .getByRole('region', { name: 'This browser' })
    .getByRole('button', { name: 'Sign out', exact: true })
    .click()
  await first.waitForURL(url => url.pathname === '/login')
  await first.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
  await first.waitForURL(/\/mail/)
  step('the administrator registers a passkey and signs in with it')

  await first.goto(`${base}/settings/users`)
  await first.getByRole('heading', { name: 'Users', level: 1 }).waitFor()
  await fill(first, 'Email (optional)', memberEmail)
  await first.getByRole('button', { name: 'Create invite link' }).click()
  const inviteUrl = (await first.locator('.admin-link code').first().textContent())!.trim()
  assert.match(inviteUrl, /\/login\?invite=/)
  step('the administrator creates an invite link')

  const second = await (await browser.newContext()).newPage()
  await second.goto(`${base}/login`)
  assert.equal(await second.getByText('Create an account').count(), 0)
  await second.goto(inviteUrl)
  await second.getByText('You were invited. Choose how you sign in.').waitFor()
  assert.equal(await second.getByLabel('Email', { exact: true }).inputValue(), memberEmail)
  await fill(second, 'Password', 'member passphrase one')
  await second.getByRole('button', { name: 'Create account' }).click()
  await second.waitForURL(/\/mail/)
  await second.goto(`${base}/settings/users`)
  await second.getByRole('heading', { name: 'Profile', level: 1 }).waitFor()
  assert.equal(await second.getByText('Administration').count(), 0)
  step('the invited member signs up and does not see Administration')

  const reused = await (await browser.newContext()).newPage()
  await reused.goto(inviteUrl)
  await reused.getByText('This invite link is no longer valid. Ask for a new one.').waitFor()
  step('the invite link works only once')

  await first.reload()
  await first.locator('.admin-users li', { hasText: memberEmail }).getByRole('button').click()
  await first.getByRole('menuitem', { name: 'Create reset link…' }).click()
  await first.getByRole('button', { name: 'Create reset link' }).click()
  const resetUrl = (await first.locator('.admin-link code').first().textContent())!.trim()
  assert.match(resetUrl, /\/login\?reset=/)
  step('the administrator creates a password reset link')

  const recovering = await (await browser.newContext()).newPage()
  await recovering.goto(resetUrl)
  await recovering.getByText('Choose a new password.').waitFor()
  await fill(recovering, 'Password', 'member passphrase two')
  await fill(recovering, 'Repeat new password', 'member passphrase two')
  await recovering.getByRole('button', { name: 'Set password' }).click()
  await recovering.getByText('Password set. Sign in with it now.').waitFor()
  await fill(recovering, 'Email', memberEmail)
  await fill(recovering, 'Password', 'member passphrase two')
  await recovering.getByRole('button', { name: 'Sign in', exact: true }).click()
  await recovering.waitForURL(/\/mail/)
  step('the member resets the password and signs in with the new one')

  await second.goto(`${base}/settings/profile`)
  await second.waitForURL(/\/login/)
  step('the reset signed out the member’s other browser')

  await first.goto(`${base}/settings/audit`)
  await first.getByText('created a password reset link for').waitFor()
  await first.getByText('reset their password').waitFor()
  step('both show up in the audit log')
  console.log('\nFirst run verified.')
} finally {
  await browser?.close()
  server?.kill()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  await admin.close()
  rmSync(directory, { recursive: true, force: true })
}
