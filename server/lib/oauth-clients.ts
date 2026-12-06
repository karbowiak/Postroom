import { z } from 'zod'
import { authDb } from './accounts'
import { randomToken } from './auth'

export const claudeOrigin = 'https://claude.ai'
export const chatGptOrigin = 'https://chatgpt.com'

function isAllowedRedirect(uri: string) {
  const url = new URL(uri)
  if (uri.includes('#') || url.username || url.password) return false
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return true
  if (uri === `${claudeOrigin}/api/mcp/auth_callback`) return true
  if (uri === `${chatGptOrigin}/connector_platform_oauth_redirect`) return true
  return (
    url.origin === chatGptOrigin &&
    /^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(url.pathname) &&
    uri === `${url.origin}${url.pathname}`
  )
}

const clientRegistration = z.object({
  client_name: z.string().min(1).max(100).default('MCP client'),
  redirect_uris: z.array(z.url()).min(1).max(5),
  token_endpoint_auth_method: z.literal('none').default('none'),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).optional(),
  response_types: z.array(z.literal('code')).optional(),
})

export async function registerOAuthClient(input: unknown) {
  const parsed = clientRegistration.safeParse(input)
  if (!parsed.success) return { error: 'invalid_client_metadata' }
  const { client_name, redirect_uris, token_endpoint_auth_method } = parsed.data
  if (!redirect_uris.every(isAllowedRedirect)) {
    return {
      error: 'invalid_redirect_uri',
      error_description: 'Only registered ChatGPT, Claude and loopback redirect addresses are allowed.',
    }
  }
  const client_id = randomToken()
  await authDb()
    .prepare('INSERT INTO oauth_clients(id,name,redirects,created_at) VALUES(?,?,?,?)')
    .run(client_id, client_name, JSON.stringify(redirect_uris), Date.now())
  return {
    client_id,
    client_name,
    redirect_uris,
    token_endpoint_auth_method,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }
}
