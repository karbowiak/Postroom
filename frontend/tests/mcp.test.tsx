import { expect, test } from 'nsh/test'
import { fromAccountMenu, openAt } from './helpers'

const openMcp = (width = 1440, height = 900) => openAt('./FixtureApp.tsx', 'id:mcp-tools', { width, height, host: { params: { initialPath: '/connect' } } })

test('shows the endpoint, readiness, connection facts and tool groups', async () => {
  const app = await openMcp()
  await app.waitFor('text:http://localhost:3010/mcp')
  await app.waitFor('text:Ready')
  const texts = app.texts()
  expect(texts).toContain('Connect your assistant')
  expect(texts).toContain('Local connection')
  expect(texts).toContain('Streamable HTTP')
  expect(texts).toContain('OAuth 2.0 with PKCE')
  for (const group of ['Mail', 'Mail changes', 'Calendar', 'Contacts', 'System']) expect(app.shows(`id:tool-group-${group}`)).toBe(true)
  expect(texts).toContain('mail_search')
  expect(texts).toContain('contacts_duplicates / contacts_merge_preview / contacts_merge')
})

test('copies the endpoint and confirms with a toast', async () => {
  const app = await openMcp()
  await app.waitFor('text:http://localhost:3010/mcp')
  await app.press('id:mcp-copy')
  await app.waitFor('text:MCP endpoint copied')
  expect(app.clipboard()).toBe('http://localhost:3010/mcp')
})

test('turns MCP access off and keeps it after a reload of the data', async () => {
  const app = await openMcp()
  await app.waitFor('text:Ready')
  await app.press('id:mcp-access-switch')
  await app.waitFor('text:Access off')
  // Away and back: the page reads the saved setting again.
  await fromAccountMenu(app, 'activity')
  await app.waitFor('id:activity-page')
  await fromAccountMenu(app, 'mcp')
  await app.waitFor('text:Access off')
  await app.press('id:mcp-access-switch')
  await app.waitFor('text:Ready')
})

test('revokes the personal token and creates a new one with chosen permissions', async () => {
  const app = await openMcp()
  await app.waitFor('id:token-active')
  expect(app.texts()).toContain('mail.read, mail.write')
  await app.press('label:Revoke personal token')
  await app.waitFor('id:token-revoke-confirm')
  await app.press('id:token-revoke-confirm')
  await app.waitFor('text:No personal token')
  await app.press('label:Allow calendar changes')
  await app.press('id:token-create')
  await app.waitFor('id:token-value')
  expect(app.value('id:token-value')).toContain('prt_synthetic_')
  await app.waitFor('text:mail.read, calendar.write')
  expect(app.texts()).toContain('Replace token')
  await app.press('label:Copy token')
  await app.waitFor('text:Copied')
})

test('a new token shows read-only and MCP pads its column on phones', async () => {
  const app = await openMcp()
  await app.press('label:Revoke personal token')
  await app.press('id:token-revoke-confirm')
  await app.waitFor('text:No personal token')
  await app.press('id:token-create')
  await app.waitFor('id:token-value')
  // Shown to copy, not to edit.
  expect(app.enabled('id:token-value')).toBe(false)
  await app.setViewport(390, 844)
  await app.waitFor('id:mcp-hero')
  const page = app.layout('id:mcp-page')!
  const hero = app.layout('id:mcp-hero')!
  expect(hero.x - page.x).toBeGreaterThanOrEqual(14)
})
