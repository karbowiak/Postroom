import { STATUS_CODES } from 'node:http'
import { getHeader, readBody, type H3Event } from 'h3'
import { isMcpRootPost } from './mcp-http'
import { supportedScopes } from './mcp-scopes'

const requestPaths = new Set([
  '/mcp',
  '/oauth/authorize',
  '/oauth/consent',
  '/oauth/register',
  '/oauth/revoke',
  '/oauth/token',
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-authorization-server/mcp',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/openid-configuration',
  '/.well-known/openid-configuration/mcp',
])

const mcpMethods = new Set([
  'initialize',
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/progress',
  'ping',
  'completion/complete',
  'logging/setLevel',
  'prompts/get',
  'prompts/list',
  'resources/list',
  'resources/read',
  'resources/subscribe',
  'resources/templates/list',
  'resources/unsubscribe',
  'server/discover',
  'tools/call',
  'tools/list',
])

const oauthErrors = new Set([
  'access_denied',
  'invalid_client',
  'invalid_client_metadata',
  'invalid_grant',
  'invalid_redirect_uri',
  'invalid_request',
  'invalid_scope',
  'invalid_target',
  'unsupported_grant_type',
])

type OAuthDiscoveryOrigin = 'allowed' | 'absent' | 'other'
type OAuthScopeLogField = 'oauthRequestedScopes' | 'oauthGrantedScopes'
const oauthScopes = new Set<string>(supportedScopes)
type RequestDetails = {
  clientId?: string
  mcpMethod?: string
  oauthDiscoveryOrigin?: OAuthDiscoveryOrigin
  oauthGrantType?: 'authorization_code' | 'refresh_token'
  oauthRequestedScopes?: string[]
  oauthGrantedScopes?: string[]
  oauthRevokedTokenKind?: 'access' | 'refresh'
  reason?: string
}
const details = new WeakMap<H3Event, RequestDetails>()

function logPath(url: string) {
  const path = url.split('?')[0]!.replace(/\/$/, '')
  if (requestPaths.has(path)) return path
  // An unknown path can contain arbitrary values, including credentials.
  return /^\/(?:oauth|\.well-known)\//.exec(path)?.[0].concat('*')
}

export function startMcpHttpLog(event: H3Event) {
  const path = isMcpRootPost(event) ? '/' : logPath(event.path)
  const response = event.node?.res
  if (!path || !response) return
  const start = performance.now()
  const request: RequestDetails = {}
  details.set(event, request)
  response.once('finish', () => {
    const status = response.statusCode
    const reason = status >= 400 ? (request.reason ?? STATUS_CODES[status] ?? 'Request failed') : undefined
    console.info(
      '[mcp-http]',
      JSON.stringify({
        method: event.method,
        path,
        status,
        durationMs: Math.round(performance.now() - start),
        ...request,
        reason,
      }),
    )
  })
}

/** Call only with an ID assigned by Postroom and confirmed by the database or OAuth grant. */
export function noteMcpOAuthClient(event: H3Event, clientId: string | null) {
  const request = details.get(event)
  if (request && clientId) request.clientId = clientId
}

export function noteOAuthGrantType(event: H3Event, grantType: unknown) {
  const request = details.get(event)
  if (request && (grantType === 'authorization_code' || grantType === 'refresh_token')) {
    request.oauthGrantType = grantType
  }
}

export function noteOAuthScopes(event: H3Event, field: OAuthScopeLogField, scope: string) {
  const request = details.get(event)
  if (request) request[field] = scope.split(' ').filter(value => oauthScopes.has(value))
}

export function noteOAuthDiscoveryOrigin(event: H3Event, origin: OAuthDiscoveryOrigin) {
  const request = details.get(event)
  if (request) request.oauthDiscoveryOrigin = origin
}

export function noteOAuthRevokedTokenKind(event: H3Event, kind: string) {
  const request = details.get(event)
  if (request && (kind === 'access' || kind === 'refresh')) request.oauthRevokedTokenKind = kind
}

export function noteMcpHttpError(event: H3Event, reason: string) {
  const request = details.get(event)
  if (request) request.reason = reason
}

export async function noteMcpMethod(event: H3Event) {
  const request = details.get(event)
  if (!request || event.method !== 'POST') return

  // H3 reuses its buffered body for the SDK. Leave unknown-length and large
  // bodies to the SDK so it can enforce its streaming size limit.
  const length = Number(getHeader(event, 'content-length'))
  if (!Number.isInteger(length) || length < 1 || length > 64 * 1024) return
  const body: unknown = await readBody(event).catch(() => undefined)
  if (Array.isArray(body)) {
    request.mcpMethod = 'batch'
  } else if (body && typeof body === 'object' && 'method' in body && typeof body.method === 'string') {
    request.mcpMethod = mcpMethods.has(body.method) ? body.method : 'unknown'
  }
}

export async function noteMcpResponseError(event: H3Event, body: unknown) {
  const request = details.get(event)
  if (!request || request.reason || !body || typeof body !== 'object') return
  if (body instanceof Response) {
    if (body.status !== 400) return
    const data: unknown = await body
      .clone()
      .json()
      .catch(() => undefined)
    if (!data || typeof data !== 'object' || !('error' in data)) return
    const error = data.error
    if (!error || typeof error !== 'object' || !('message' in error)) return
    const message = error.message
    if (typeof message !== 'string') return
    if (message.startsWith('Bad Request: Unsupported protocol version:')) {
      request.reason = 'unsupported_protocol_version'
    } else if (message.startsWith('Parse error')) {
      request.reason = 'invalid_json_rpc'
    }
  } else if ('error' in body && typeof body.error === 'string' && oauthErrors.has(body.error)) {
    request.reason = body.error
  }
}
