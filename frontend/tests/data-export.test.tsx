// Settings → Profile → Export your data, over fixture data: starting an export asks to confirm it is
// you, its progress shows until it is ready, and Download, Delete and Cancel act on it.
import { expect, test } from 'nsh/test'
import { downloadPlan, nativeSaveLimit } from '../features/settings/sections/DataExportSettings'
import { openAt } from './helpers'
import type { OpenOptions } from './helpers'

const password = 'correct horse battery staple'
const id = '5f3c1a9e2b7d4c6a8e0f1b2c3d4e5f60'

/** Settings → Profile with `params` (tests/FixtureApp.tsx); null where the run cannot take `options`. */
const open = (ready: string, params: Record<string, unknown> = {}, options: OpenOptions = {}) =>
  openAt('./FixtureApp.tsx', ready, { width: 1440, height: 900, ...options, host: { params: { initialPath: '/settings/profile', ...params } } })
    .catch(error => {
      if (error?.code === 'ERR_NSH_TEST_UNSUPPORTED') return null
      throw error
    })

test('starting an export asks to confirm it is you, then shows its progress until it is ready', async () => {
  const app = (await open('id:export-start', { unverified: true, totpOff: true }))!
  expect(app.texts()).toContain('Export your data')
  await app.press('id:export-start')
  await app.waitFor('id:verify-dialog')
  await app.type('id:verify-password', password)
  await app.press('id:verify-submit')
  await app.waitFor('id:export-building')
  expect(app.texts()).toContain('Building your export')
  await app.waitUntil(() => app.texts().some(text => /^Reading mail · [\d,]+ of 5,210 items$/.test(text)))
  await app.waitFor('id:export-ready', { timeout: 15_000 })
  expect(app.texts().some(text => text.startsWith('3.3 MB · Expires '))).toBe(true)
  expect(app.shows('id:export-download')).toBe(true)
})

test('Cancel asks first, then removes the export being built', async () => {
  const app = (await open('id:export-building', { dataExport: 'building' }))!
  expect(app.texts()).toContain('Reading mail · 1,840 of 5,210 items')
  await app.press('id:export-cancel')
  await app.waitFor('id:export-confirm')
  expect(app.texts()).toContain('Cancel the export?')
  await app.press('id:export-confirm-submit')
  await app.waitFor('id:export-start')
  expect(app.shows('id:export-building')).toBe(false)
})

test('Delete asks first, then removes a ready export', async () => {
  const app = (await open('id:export-ready', { dataExport: 'ready' }))!
  await app.press('id:export-delete')
  await app.waitFor('id:export-confirm')
  expect(app.texts()).toContain('Delete the export?')
  await app.press('id:export-confirm-submit')
  await app.waitFor('id:export-start')
  expect(app.shows('id:export-ready')).toBe(false)
})

test('a failed export says why, and goes with Delete', async () => {
  const app = (await open('id:export-failed', { dataExport: 'failed' }))!
  expect(app.texts()).toContain('The export failed')
  expect(app.texts()).toContain('The server ran out of disk space while it wrote the export.')
  await app.press('id:export-delete')
  await app.waitFor('id:export-start')
})

test('an expired export says so, and Export again starts a new one', async () => {
  const app = (await open('id:export-expired', { dataExport: 'expired' }))!
  expect(app.texts()).toContain('Your export expired')
  expect(app.texts().some(text => text.startsWith('It expired on '))).toBe(true)
  await app.press('id:export-start')
  await app.waitFor('id:export-building')
})

test('on a native host Download saves the archive to Downloads with the session', async () => {
  const app = await open('id:export-ready', { dataExport: 'ready', files: true }, {
    modules: { 'fs/promises': { exists: false, writeFile: null }, os: { homedir: '/synthetic-home' } },
  })
  if (!app) return
  await app.press('id:export-download')
  await app.waitFor('text:Saved to Downloads')
  expect(app.texts()).toContain('postroom-export-2026-12-06.zip')
})

test('a native host sends an export too large for it to the browser', async () => {
  const app = (await open('id:export-ready', { dataExport: 'large', files: true }))!
  await app.press('id:export-download')
  await app.waitFor('text:Download it in a browser')
})

test('on the web Download opens the route at the server, with no token in the address', () => {
  // A headless web host has no page origin, so the plan is checked here; the browser sends its
  // session cookie with the request.
  expect(downloadPlan({ id, size: 412_000_000 }, { native: false, origin: 'https://postroom.example' }))
    .toEqual({ kind: 'open', url: `https://postroom.example/api/account/export/${id}/download` })
  expect(downloadPlan({ id, size: 3_412_000 }, { native: false })).toEqual({ kind: 'unavailable' })
  expect(downloadPlan({ id, size: 3_412_000 }, { native: true })).toEqual({ kind: 'save', path: `/api/account/export/${id}/download` })
  expect(downloadPlan({ id, size: nativeSaveLimit + 1 }, { native: true })).toEqual({ kind: 'too-large' })
})
