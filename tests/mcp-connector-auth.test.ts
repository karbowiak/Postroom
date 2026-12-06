import { createHash, randomUUID } from 'node:crypto'
import { defineEventHandler, getQuery, readBody, setResponseStatus } from 'h3'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { authDb, defaultAccount, digest } from '../server/lib/accounts'
import { exchangeTokens, issueCode, resourceUrl, validateAuthorization } from '../server/lib/oauth'
import { mcpAccessOff } from '../server/lib/mcp-access'
import cors from '../server/middleware/oauth-cors'
import mcp from '../server/mcp'
import { validateInput } from '../server/utils/validation'
import { requestEvent, responseHeader } from './helpers/http'

vi.mock('@nuxtjs/mcp-toolkit/server', () => ({
  defineMcpHandler: (definition: unknown) => definition,
  defineMcpResource: (definition: unknown) => definition,
}))

const origins = ['https://chatgpt.com', 'https://claude.ai']
const callbacks = [
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://chatgpt.com/connector/oauth/specific-callback',
  'https://claude.ai/api/mcp/auth_callback',
  'http://127.0.0.1:45012/callback',
]
const verifier = 'x'.repeat(64)
const challenge = createHash('sha256').update(verifier).digest('base64url')

beforeAll(() => {
  for (const [name, value] of Object.entries({
    defineEventHandler,
    getQuery,
    readBody,
    setResponseStatus,
    validateInput,
  })) {
    vi.stubGlobal(name, value)
  }
})
afterAll(() => vi.unstubAllGlobals())

function request(path: string, method = 'GET', headers?: HeadersInit, body?: unknown) {
  const event = requestEvent(new Request(new URL(path, resourceUrl), { method, headers }))
  if (body !== undefined) Object.assign(event.node.req, { body })
  return event
}

async function register(redirectUri: string, extras: Record<string, unknown> = {}) {
  const { default: handler } = await import('../server/routes/oauth/register.post')
  const event = request(
    '/oauth/register',
    'POST',
    { 'content-type': 'application/json' },
    {
      redirect_uris: [redirectUri],
      ...extras,
    },
  )
  return { body: await handler(event), status: event.node.res.statusCode }
}

function authorization(clientId: string, redirectUri: string) {
  return {
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: resourceUrl,
    state: 'test-state',
  }
}

function grant(clientId: string, callback: URL) {
  return {
    client_id: clientId,
    grant_type: 'authorization_code',
    code_verifier: verifier,
    code: callback.searchParams.get('code')!,
    redirect_uri: callback.origin + callback.pathname,
    resource: resourceUrl,
  }
}

it.each(callbacks)('registers %s and binds the PKCE grant to the resource and issuer', async redirect => {
  const registered = await register(redirect)
  expect(registered).toMatchObject({
    status: 201,
    body: { client_id: expect.any(String), redirect_uris: [redirect], token_endpoint_auth_method: 'none' },
  })
  const id = registered.body.client_id!
  const pending = authorization(id, redirect)
  await expect(validateAuthorization({ ...pending, resource: '' })).rejects.toThrow('Invalid resource')
  const callback = new URL(await issueCode(await validateAuthorization(pending)))
  expect(callback.origin + callback.pathname).toBe(redirect)
  expect(callback.searchParams.get('iss')).toBe(new URL(resourceUrl).origin)
  expect(callback.searchParams.get('state')).toBe(pending.state)
  const tokenGrant = grant(id, callback)
  await expect(exchangeTokens({ ...tokenGrant, resource: ['https://other.example/mcp'] })).rejects.toThrow(
    'invalid_target',
  )
  const results = await Promise.allSettled([exchangeTokens(tokenGrant), exchangeTokens(tokenGrant)])
  expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
})

it.each([
  'https://claude.ai/api/mcp/auth_callback?next=https://example.test',
  'https://claude.ai/api/mcp/auth_callback#',
  'https://claude.ai/api/mcp/other',
  'https://claude.ai.evil.test/api/mcp/auth_callback',
  'https://chatgpt.com/connector/oauth/a/b',
  'https://chatgpt.com@evil.test/connector_platform_oauth_redirect',
  'http://127.0.0.1.evil.test/callback',
])('rejects unapproved redirect %s', async uri => {
  expect(await register(uri)).toMatchObject({ status: 400, body: { error: 'invalid_redirect_uri' } })
})

it('advertises authorization and protected resource discovery with scoped CORS', async () => {
  const { default: metadata } = await import('../server/routes/.well-known/oauth-authorization-server.get')
  const { default: protectedResource } =
    await import('../server/routes/.well-known/oauth-protected-resource/mcp.get')
  const { default: root } = await import('../server/routes/.well-known/oauth-protected-resource.get')
  const discovery = '/.well-known/oauth-protected-resource/mcp'
  const issuer = new URL(resourceUrl).origin
  await expect(mcp.middleware!(request('/mcp'), vi.fn())).rejects.toMatchObject({ statusCode: 401 })
  const badToken = request('/mcp', 'GET', { authorization: 'Bearer invalid' })
  await expect(mcp.middleware!(badToken, vi.fn())).rejects.toMatchObject({ statusCode: 401 })
  expect(responseHeader(badToken, 'WWW-Authenticate')).toContain(
    `error="invalid_token", resource_metadata="${issuer}/.well-known/oauth-protected-resource"`,
  )
  expect(await metadata(request('/.well-known/oauth-authorization-server'))).toMatchObject({
    issuer,
    registration_endpoint: `${issuer}/oauth/register`,
    authorization_response_iss_parameter_supported: true,
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  })
  expect(await protectedResource(request(discovery))).toMatchObject({
    resource: resourceUrl,
    authorization_servers: [issuer],
  })
  expect(await root(request('/.well-known/oauth-protected-resource'))).toEqual(
    await protectedResource(request(discovery)),
  )
  for (const origin of origins) {
    const metaRequest = request(discovery, 'GET', { origin })
    await cors(metaRequest)
    expect(responseHeader(metaRequest, 'Access-Control-Allow-Origin')).toBe(origin)
    const preflight = request('/oauth/token', 'OPTIONS', { origin })
    await cors(preflight)
    expect(preflight.node.res.statusCode).toBe(204)
    expect(responseHeader(preflight, 'Access-Control-Allow-Methods')).toBe('POST')
    expect(responseHeader(preflight, 'Access-Control-Allow-Origin')).toBe(origin)
    const consent = request('/api/oauth/consent', 'GET', { origin })
    await cors(consent)
    expect(responseHeader(consent, 'Access-Control-Allow-Origin')).toBe('')
  }
  const untrusted = request('/oauth/token', 'OPTIONS', { origin: 'https://claude.ai.example.test' })
  await cors(untrusted)
  expect(responseHeader(untrusted, 'Access-Control-Allow-Origin')).toBe('')
})

it('pauses both token types and OAuth consent until the account turns MCP access back on', async () => {
  const { default: tokenHandler } = await import('../server/routes/oauth/token.post')
  const { default: readAccess } = await import('../server/api/settings/mcp-access.get')
  const { default: updateAccess } = await import('../server/api/settings/mcp-access.patch')
  const { default: readConsent } = await import('../server/api/oauth/consent.get')
  const account = (await defaultAccount())!
  const token = randomUUID()
  await authDb()
    .prepare('INSERT INTO api_tokens(token_hash,account_id,created_at) VALUES(?,?,?)')
    .run(digest(token), account.id, Date.now())
  const session = randomUUID()
  await authDb()
    .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
    .run(digest(session), account.id, account.email, Date.now() + 60_000)
  const cookie = `imapmcp_session=${session}`
  const authenticate = (value: string) =>
    mcp.middleware!(request('/mcp', 'POST', { authorization: `bearer ${value}` }), vi.fn())
  const change = (enabled: boolean) =>
    updateAccess(request('/api/settings/mcp-access', 'PATCH', { cookie }, { enabled }))
  const exchangeAtEndpoint = async (data: Record<string, string>) => {
    const event = request(
      '/oauth/token',
      'POST',
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams(data).toString(),
    )
    return { body: await tokenHandler(event), status: event.node.res.statusCode }
  }

  const redirect = callbacks[2]!
  const clientId = (await register(redirect)).body.client_id!
  const args = authorization(clientId, redirect)
  const consent = () =>
    readConsent(request(`/api/oauth/consent?${new URLSearchParams(args)}`, 'GET', { cookie }))
  const authorized = await validateAuthorization(args)
  const firstGrant = grant(clientId, new URL(await issueCode(authorized, account.id)))
  const first = await exchangeAtEndpoint(firstGrant)
  expect(first).toMatchObject({
    status: 200,
    body: { access_token: expect.any(String), refresh_token: expect.any(String) },
  })
  if (!('access_token' in first.body)) throw new Error('Expected OAuth tokens')
  const { access_token: access, refresh_token: refreshToken } = first.body
  const refresh = {
    client_id: clientId,
    grant_type: 'refresh_token',
    resource: resourceUrl,
    refresh_token: refreshToken,
  }
  const unusedGrant = grant(clientId, new URL(await issueCode(authorized, account.id)))

  expect(await readAccess(request('/api/settings/mcp-access', 'GET', { cookie }))).toEqual({ enabled: true })
  expect(await consent()).toMatchObject({ mcpEnabled: true })
  await expect(authenticate(token)).resolves.toBeUndefined()
  await expect(authenticate(access)).resolves.toBeUndefined()
  expect(await change(false)).toEqual({ enabled: false })
  expect(await consent()).toMatchObject({ mcpEnabled: false })
  await expect(authenticate(token)).rejects.toMatchObject({ statusCode: 403, message: mcpAccessOff })
  await expect(authenticate(access)).rejects.toMatchObject({ statusCode: 403, message: mcpAccessOff })
  await expect(issueCode(authorized, account.id)).rejects.toThrow(mcpAccessOff)
  for (const pending of [unusedGrant, refresh]) {
    expect(await exchangeAtEndpoint(pending)).toEqual({
      status: 403,
      body: { error: 'access_denied', error_description: mcpAccessOff },
    })
  }
  expect(await change(true)).toEqual({ enabled: true })
  await expect(authenticate(token)).resolves.toBeUndefined()
  await expect(authenticate(access)).resolves.toBeUndefined()
  expect(await exchangeAtEndpoint(unusedGrant)).toMatchObject({ status: 200 })
  expect(await exchangeAtEndpoint({ ...refresh, scope: 'mail.send' })).toEqual({
    status: 400,
    body: { error: 'invalid_scope' },
  })
  const results = await Promise.allSettled([exchangeTokens(refresh), exchangeTokens(refresh)])
  expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
})
