import 'dotenv/config'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { authDb, defaultAccount, credentials, digest } from '../server/lib/accounts'
import { randomToken } from '../server/lib/auth'
import { createHash } from 'node:crypto'
import { initializeScriptDatabase, closePostgres } from './lib/database-runtime'

await initializeScriptDatabase()
const saved = await credentials((await defaultAccount())!.id)
const mcpToken = randomToken()
let cookie = ''
let registeredId = ''
try {
  await authDb()
    .prepare('INSERT INTO api_tokens(token_hash,account_id,created_at) VALUES(?,?,?)')
    .run(digest(mcpToken), (await defaultAccount())!.id, Date.now())

  const base = 'http://localhost:3010'
  const denied = await fetch(`${base}/api/status`)
  assert.equal(denied.status, 401)
  const iconResponse = await fetch(base + '/api/_nuxt_icon/lucide?icons=mail,calendar-days,brain-circuit')
  assert.equal(iconResponse.status, 200)
  assert.ok((await iconResponse.json()).icons.mail)
  const badInput = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ email: 'invalid', password: '' }),
  })
  assert.equal(badInput.status, 400)
  // Mailbox sign-in works only for accounts that have not set a Postroom password yet.
  const login = await fetch(`${base}/api/auth/mail-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({
      email: saved.mail.user,
      password: saved.mail.password,
      server: `${saved.mail.security === 'starttls' ? 'imap://' : ''}${saved.mail.host}:${saved.mail.port}`,
    }),
  })
  assert.equal(login.status, 200, `Login failed: ${login.status}`)
  cookie = login.headers.get('set-cookie')!.split(';')[0]!
  const request = async (path: string) => {
    const response = await fetch(base + path, { headers: { Cookie: cookie } })
    assert.equal(response.status, 200, path)
    return response.json()
  }
  const state = await request('/api/status')
  for (const view of ['mail', 'calendar', 'contacts', 'mcp', 'activity', 'settings']) {
    const rendered = await fetch(
      base + (view === 'mail' ? '/mail/inbox' : view === 'mcp' ? '/connect' : `/${view}`),
      { headers: { Cookie: cookie } },
    )
    assert.equal(rendered.status, 200, `SSR ${view}`)
    assert.ok((await rendered.text()).includes('Postroom'))
  }
  const recent = await request('/api/mail?limit=2')
  if (recent.messages.length) {
    const item = await request(`/api/mail/${recent.messages[0].id}`)
    assert.equal(typeof item.text, 'string')
  }
  const contacts = await request('/api/contacts?limit=2')
  if (contacts.contacts.length) {
    assert.equal((await request(`/api/contacts/${contacts.contacts[0].id}`)).id, contacts.contacts[0].id)
  }
  const events = await request(
    `/api/calendar?start=${encodeURIComponent(new Date().toISOString())}&end=${encodeURIComponent(new Date(Date.now() + 30 * 86400_000).toISOString())}`,
  )
  if (events.events.length) {
    assert.equal(
      (await request(`/api/calendar/${encodeURIComponent(events.events[0].id)}`)).id,
      events.events[0].id,
    )
  }
  const client = new Client({ name: 'imapmcp-smoke', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } },
    }),
  )
  const tools = await client.listTools()
  assert.ok(tools.tools.some(tool => tool.name === 'mail_send' && tool.annotations?.readOnlyHint === false))
  assert.ok(tools.tools.some(tool => tool.name === 'mail_get' && tool.annotations?.readOnlyHint === true))
  const result = await client.callTool({ name: 'index_status', arguments: {} })
  assert.ok(!result.isError)
  const searched = await client.callTool({
    name: 'mail_search',
    arguments: { query: 'faktura betaling', mode: 'hybrid', limit: 2 },
  })
  assert.ok(!searched.isError)
  await client.close()
  const registration = await fetch(base + '/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Postroom integration test',
      redirect_uris: ['http://localhost:12345/callback'],
      token_endpoint_auth_method: 'none',
    }),
  })
  assert.equal(registration.status, 201)
  const registered = await registration.json()
  registeredId = registered.client_id
  const verifier = 'v'.repeat(64)
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const authorization = {
    client_id: registered.client_id,
    redirect_uri: 'http://localhost:12345/callback',
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: base + '/mcp',
    state: 'integration-test',
  }
  const consent = await fetch(base + '/api/oauth/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
    body: JSON.stringify({
      ...authorization,
      grantedScopes: ['mail.read', 'calendar.read', 'contacts.read'],
    }),
  })
  assert.equal(consent.status, 200)
  const approved = await consent.json()
  const callback = new URL(approved.redirect)
  assert.equal(callback.searchParams.get('state'), 'integration-test')
  const exchange = await fetch(base + '/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: registered.client_id,
      redirect_uri: authorization.redirect_uri,
      code: callback.searchParams.get('code')!,
      code_verifier: verifier,
      resource: base + '/mcp',
    }),
  })
  assert.equal(exchange.status, 200)
  const tokens = await exchange.json()
  assert.ok(tokens.access_token)
  const oauthClient = new Client({ name: 'imapmcp-oauth-smoke', version: '1.0.0' })
  await oauthClient.connect(
    new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    }),
  )
  assert.equal((await oauthClient.listTools()).tools.length, tools.tools.length)
  await oauthClient.close()
  await fetch(base + '/oauth/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: tokens.access_token }),
  })
  const revoked = await fetch(base + '/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${tokens.access_token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'revocation-test', version: '1' },
      },
    }),
  })
  assert.equal(revoked.status, 401)
  await authDb().prepare('DELETE FROM oauth_clients WHERE id=?').run(registered.client_id)
  console.log(
    JSON.stringify(
      {
        login: 'verified against IMAP',
        unauthenticatedAccess: 'blocked',
        serverRenderedPages: 6,
        oauthPKCEAndRevocation: 'passed',
        mailIndexed: state.mail.messages,
        contacts: contacts.total,
        eventsNext30Days: events.total,
        mcpTools: tools.tools.map(tool => tool.name),
        mcpCalls: 'passed',
        calendarWarnings: events.warnings,
        embeddingQueue: state.embeddings.queue,
      },
      null,
      2,
    ),
  )
} finally {
  await authDb().prepare('DELETE FROM api_tokens WHERE token_hash=?').run(digest(mcpToken))
  if (registeredId) {
    await authDb().prepare('DELETE FROM oauth_tokens WHERE client_id=?').run(registeredId)
    await authDb().prepare('DELETE FROM oauth_codes WHERE client_id=?').run(registeredId)
    await authDb().prepare('DELETE FROM oauth_clients WHERE id=?').run(registeredId)
  }
  if (cookie) {
    await fetch('http://localhost:3010/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'http://localhost:3010' },
    })
  }
  await closePostgres()
}
