import { appendHeader, defineEventHandler, getHeader, sendNoContent, setHeader, type H3Event } from 'h3'
import { publicUrl } from '../lib/config'
import { mcpHttpError } from '../lib/mcp-http'
import { noteMcpHttpError, noteOAuthDiscoveryOrigin } from '../lib/mcp-http-log'
import { chatGptOrigin, claudeOrigin } from '../lib/oauth-clients'

function mcpCors(event: H3Event) {
  setHeader(event, 'Cache-Control', 'no-store')
  appendHeader(event, 'Vary', 'Origin')
  const origin = getHeader(event, 'origin')
  if (origin === undefined) return
  if (origin !== publicUrl && origin !== chatGptOrigin && origin !== claudeOrigin) {
    noteMcpHttpError(event, 'origin_not_allowed')
    return mcpHttpError(403, 'MCP request origin is not allowed')
  }
  setHeader(event, 'Access-Control-Allow-Origin', origin)
  setHeader(event, 'Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id')
  if (event.method !== 'OPTIONS') return
  setHeader(event, 'Access-Control-Allow-Methods', 'GET, POST, DELETE')
  setHeader(
    event,
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID',
  )
  return sendNoContent(event)
}

export default defineEventHandler(event => {
  const path = event.path.split('?')[0]!
  if (path === '/mcp' || path === '/mcp/') return mcpCors(event)
  // Apply CORS to discovery probes even when the requested issuer path does not exist.
  const discovery =
    /^\/\.well-known\/(?:oauth-authorization-server|oauth-protected-resource|openid-configuration)(?:\/mcp)?$/.test(
      path,
    )
  const grant = /^\/oauth\/(register|token|revoke)$/.test(path)
  if (!discovery && !grant) return

  setHeader(event, 'Vary', 'Origin')
  const origin = getHeader(event, 'origin')
  const allowed = origin === chatGptOrigin || origin === claudeOrigin
  if (discovery) {
    noteOAuthDiscoveryOrigin(event, allowed ? 'allowed' : origin === undefined ? 'absent' : 'other')
  }
  if (!allowed) return

  setHeader(event, 'Access-Control-Allow-Origin', origin)
  if (event.method !== 'OPTIONS') return
  setHeader(event, 'Access-Control-Allow-Methods', discovery ? 'GET' : 'POST')
  setHeader(event, 'Access-Control-Allow-Headers', 'Content-Type, MCP-Protocol-Version')
  return sendNoContent(event)
})
