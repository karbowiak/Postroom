import { createHash, randomUUID } from 'node:crypto'
import { defineEventHandler, getQuery, readBody, setResponseStatus } from 'h3'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { authDb, defaultAccount, digest } from '../server/lib/accounts'
import {
  exchangeTokens,
  issueCode,
  resourceUrl,
  supportedScopes,
  validateAuthorization,
} from '../server/lib/oauth'
import { mcpAccessOff } from '../server/lib/mcp-access'
import { isMcpRootPost } from '../server/lib/mcp-http'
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

function tokenRequest(data: Record<string, string>) {
  return request(
    '/oauth/token',
    'POST',
    { 'content-type': 'application/x-www-form-urlencoded' },
    new URLSearchParams(data).toString(),
  )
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
  const { default: compatibilityMetadata } =
    await import('../server/routes/.well-known/openid-configuration.get')
  const { default: protectedResource } =
    await import('../server/routes/.well-known/oauth-protected-resource/mcp.get')
  const { default: root } = await import('../server/routes/.well-known/oauth-protected-resource.get')
  const discovery = '/.well-known/oauth-protected-resource/mcp'
  const issuer = new URL(resourceUrl).origin
  const unauthenticated = request('/mcp', 'GET', { accept: 'text/event-stream', origin: origins[0]! })
  await cors(unauthenticated)
  const challenge = await mcp.middleware!(unauthenticated, vi.fn())
  expect(challenge?.status).toBe(401)
  expect(challenge?.headers.get('content-type')).toContain('application/json')
  expect(await challenge?.json()).toEqual({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message: 'MCP authentication required' },
  })
  expect(responseHeader(unauthenticated, 'Access-Control-Expose-Headers')).toContain('WWW-Authenticate')
  expect(responseHeader(unauthenticated, 'WWW-Authenticate')).toBe(
    `Bearer resource_metadata="${issuer}${discovery}", scope="mail.read calendar.read contacts.read"`,
  )
  const badToken = request('/mcp', 'GET', { authorization: 'Bearer invalid' })
  expect((await mcp.middleware!(badToken, vi.fn()))?.status).toBe(401)
  expect(responseHeader(badToken, 'WWW-Authenticate')).toContain(
    `error="invalid_token", resource_metadata="${issuer}${discovery}"`,
  )
  const issuerMetadata = await metadata(request('/.well-known/oauth-authorization-server'))
  expect(issuerMetadata).toMatchObject({
    issuer,
    registration_endpoint: `${issuer}/oauth/register`,
    authorization_response_iss_parameter_supported: true,
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    response_modes_supported: ['query'],
  })
  expect(await compatibilityMetadata(request('/.well-known/openid-configuration'))).toEqual(issuerMetadata)
  expect(issuerMetadata.scopes_supported).not.toContain('openid')
  for (const field of [
    'subject_types_supported',
    'id_token_signing_alg_values_supported',
    'userinfo_endpoint',
    'jwks_uri',
  ]) {
    expect(issuerMetadata).not.toHaveProperty(field)
  }
  expect(await protectedResource(request(discovery))).toMatchObject({
    resource: resourceUrl,
    resource_name: 'Postroom',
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

it.each(['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server/mcp'])(
  'lets allowed browsers read the result of %s discovery',
  async path => {
    const origin = origins[0]!
    const preflight = request(path, 'OPTIONS', { origin })
    await cors(preflight)
    expect(preflight.node.res.statusCode).toBe(204)
    expect(responseHeader(preflight, 'Access-Control-Allow-Headers')).toContain('MCP-Protocol-Version')
    const event = request(path, 'GET', { origin })
    expect(await cors(event)).toBeUndefined()
    expect(responseHeader(event, 'Access-Control-Allow-Origin')).toBe(origin)
    expect(responseHeader(event, 'Vary')).toBe('Origin')
    const thirdParty = request(path, 'GET', { origin: 'https://chatgpt.com.example.test' })
    await cors(thirdParty)
    expect(responseHeader(thirdParty, 'Access-Control-Allow-Origin')).toBe('')
  },
)

it('returns a non-cacheable rotated token pair for the same resource and scopes', async () => {
  const { default: tokenHandler } = await import('../server/routes/oauth/token.post')
  const redirect = callbacks[0]!
  const clientId = (await register(redirect)).body.client_id!
  const scope = [...supportedScopes].sort().join(' ')
  const authorized = await validateAuthorization({ ...authorization(clientId, redirect), scope })
  const callback = new URL(await issueCode(authorized))
  const issued = await exchangeTokens(grant(clientId, callback))
  const refresh = { client_id: clientId, grant_type: 'refresh_token', refresh_token: issued.refresh_token }

  const wrongAudience = tokenRequest({ ...refresh, resource: resourceUrl + '/' })
  expect(await tokenHandler(wrongAudience)).toEqual({ error: 'invalid_target' })
  expect(wrongAudience.node.res.statusCode).toBe(400)

  const event = tokenRequest({ ...refresh, resource: resourceUrl })
  const body = await tokenHandler(event)
  expect(event.node.res.statusCode).toBe(200)
  expect(responseHeader(event, 'Cache-Control')).toBe('no-store')
  expect(responseHeader(event, 'Pragma')).toBe('no-cache')
  expect(body).toEqual({
    access_token: expect.any(String),
    refresh_token: expect.any(String),
    token_type: 'Bearer',
    expires_in: 3600,
    scope,
  })
  if (!('access_token' in body)) throw new Error('Expected OAuth tokens')
  expect(body.access_token).not.toBe(issued.access_token)
  expect(body.refresh_token).not.toBe(issued.refresh_token)
  expect(await tokenHandler(tokenRequest(refresh))).toEqual({ error: 'invalid_grant' })
  const mcpRequest = request('/mcp', 'GET', { authorization: `Bearer ${body.access_token}` })
  expect(await mcp.middleware!(mcpRequest, vi.fn())).toBeUndefined()
})

it.each([new URL(resourceUrl).origin, ...origins])(
  'serves MCP requests and preflights from %s',
  async origin => {
    const init = request('/mcp', 'POST', {
      origin,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-11-25',
    })
    expect(await cors(init)).toBeUndefined()
    expect(responseHeader(init, 'Access-Control-Allow-Origin')).toBe(origin)
    expect(responseHeader(init, 'Vary')).toContain('Origin')
    const preflight = request('/mcp/', 'OPTIONS', {
      origin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization, content-type, mcp-protocol-version, mcp-method',
    })
    await cors(preflight)
    expect(preflight.node.res.statusCode).toBe(204)
    expect(responseHeader(preflight, 'Access-Control-Allow-Origin')).toBe(origin)
    expect(responseHeader(preflight, 'Access-Control-Allow-Headers')).toContain('Authorization')
    expect(responseHeader(preflight, 'Access-Control-Allow-Headers')).toContain('Mcp-Method')
  },
)

it('allows MCP requests without an Origin header', async () => {
  const event = request('/mcp', 'POST')
  expect(await cors(event)).toBeUndefined()
  expect(responseHeader(event, 'Access-Control-Allow-Origin')).toBe('')
})

it.each([
  ['/', 'POST', { 'content-type': 'application/json; charset=utf-8' }, true],
  ['/?probe=1', 'POST', { accept: 'application/json, text/event-stream' }, true],
  ['/', 'POST', { authorization: 'bearer fixture' }, true],
  ['/', 'POST', { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' }, false],
  ['/', 'POST', { 'content-type': 'multipart/form-data; boundary=fixture' }, false],
  ['/', 'POST', { accept: 'text/html' }, false],
  ['/', 'GET', { authorization: 'Bearer fixture' }, false],
  ['/mcp', 'POST', { 'content-type': 'application/json' }, false],
] as const)(
  'recognizes MCP requests at %s with method %s and headers %j',
  (path, method, headers, expected) => {
    expect(isMcpRootPost(request(path, method, headers))).toBe(expected)
  },
)

it('permits a ChatGPT preflight for an MCP POST at the origin', async () => {
  const event = request('/', 'OPTIONS', {
    origin: origins[0]!,
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'authorization, content-type',
  })
  await cors(event)
  expect(event.node.res.statusCode).toBe(204)
  expect(responseHeader(event, 'Access-Control-Allow-Origin')).toBe(origins[0])
  expect(responseHeader(event, 'Access-Control-Allow-Methods')).toBe('POST')
})

it.each(['https://chatgpt.com.example.test', 'https://chat.openai.com', 'https://chatgpt.com/', 'null', ''])(
  'rejects the untrusted MCP origin %j',
  async origin => {
    for (const method of ['POST', 'OPTIONS']) {
      const event = request('/mcp', method, { origin })
      const response = await cors(event)
      if (!response) throw new Error('Expected the origin to be rejected')
      expect(response.status).toBe(403)
      expect(responseHeader(event, 'Access-Control-Allow-Origin')).toBe('')
      expect(await response.json()).toMatchObject({
        jsonrpc: '2.0',
        error: { message: 'MCP request origin is not allowed' },
      })
    }
  },
)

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
    const event = tokenRequest(data)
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
  for (const value of [token, access]) {
    const response = await authenticate(value)
    expect(response?.status).toBe(403)
    expect(await response?.json()).toMatchObject({ error: { message: mcpAccessOff } })
  }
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
