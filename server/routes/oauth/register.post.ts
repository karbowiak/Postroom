import { z } from 'zod'
import { authDb as db } from '../../lib/accounts'
import { randomToken, rateLimit } from '../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'oauth-register', 30, 3600000)
  const body = validateInput(
    z.object({
      client_name: z.string().min(1).max(100).default('MCP client'),
      redirect_uris: z.array(z.url()).min(1).max(5),
      token_endpoint_auth_method: z.literal('none').default('none'),
    }),
    await readBody(event),
  )
  for (const uri of body.redirect_uris) {
    const url = new URL(uri)
    const chatgpt =
      url.origin === 'https://chatgpt.com' &&
      (url.pathname === '/connector_platform_oauth_redirect' || url.pathname.startsWith('/connector/oauth/'))
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if ((!chatgpt && !local) || url.hash || url.username || url.password) {
      throw createError({ statusCode: 400, message: 'Only ChatGPT and loopback redirect URIs are allowed' })
    }
  }
  const id = randomToken()
  await db()
    .prepare('INSERT INTO oauth_clients(id,name,redirects,created_at) VALUES(?,?,?,?)')
    .run(id, body.client_name, JSON.stringify(body.redirect_uris), Date.now())
  setResponseStatus(event, 201)
  return {
    ...body,
    client_id: id,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }
})
