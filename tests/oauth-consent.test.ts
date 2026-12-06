import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestAccount } from './helpers/accounts'
import { requestEvent } from './helpers/http'
import { registerOAuthClient } from '../server/lib/oauth-clients'
import { setMcpAccess } from '../server/lib/mcp-access'
import { resourceUrl } from '../server/lib/oauth'

const session = vi.hoisted(() => ({ accountId: '' }))
vi.mock('../server/lib/auth', async original => ({
  ...(await original<typeof import('../server/lib/auth')>()),
  requireSession: async () => ({ accountId: session.accountId }),
}))
const { default: approve } = await import('../server/api/oauth/approve.post')

const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect'
const owner = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'consent@example.test',
  password: 'x',
})
session.accountId = owner.id
await setMcpAccess(owner.id, true)
const client = (await registerOAuthClient({ client_name: 'ChatGPT', redirect_uris: [redirect] })) as {
  client_id: string
}
const authorization = {
  client_id: client.client_id,
  redirect_uri: redirect,
  response_type: 'code',
  code_challenge: createHash('sha256').update('v'.repeat(64)).digest('base64url'),
  code_challenge_method: 'S256',
  state: 'fixture',
  scope: 'mail.read mail.write mail.send calendar.read',
}

function post(body: string, type: string) {
  const event = requestEvent(
    new Request(new URL('/api/oauth/approve', resourceUrl), {
      method: 'POST',
      headers: { 'content-type': type },
    }),
  )
  Object.assign(event.node.req, { body })
  return event
}
const form = (scopes: string[]) => {
  const params = new URLSearchParams(authorization)
  for (const scope of scopes) params.append('grantedScopes', scope)
  return params.toString()
}

afterEach(() => vi.clearAllMocks())

describe('OAuth consent approval', () => {
  it('answers JavaScript with the callback that carries only the granted permissions', async () => {
    const event = post(JSON.stringify({ ...authorization, grantedScopes: ['mail.read'] }), 'application/json')
    const result = (await approve(event)) as { redirect: string }
    const callback = new URL(result.redirect)
    expect(`${callback.origin}${callback.pathname}`).toBe(redirect)
    expect(callback.searchParams.get('state')).toBe('fixture')
    expect(callback.searchParams.get('code')).toBeTruthy()
  })

  it('answers a form post without JavaScript with a page that continues to the client', async () => {
    const event = post(form(['mail.read', 'mail.send']), 'application/x-www-form-urlencoded')
    const html = String(await approve(event))
    expect(event.node.res.getHeader('content-type')).toContain('text/html')
    expect(event.node.res.getHeader('content-security-policy')).toContain("default-src 'none'")
    expect(html).toContain(
      '<meta http-equiv="refresh" content="0;url=https://chatgpt.com/connector_platform_oauth_redirect?code=',
    )
    expect(html).toContain('Continue to chatgpt.com')
  })

  it('accepts one checked permission as a single form value', async () => {
    const html = String(await approve(post(form(['calendar.read']), 'application/x-www-form-urlencoded')))
    expect(html).toContain('Access granted')
  })

  it('explains a form post with nothing checked and links back to the same request', async () => {
    const event = post(form([]), 'application/x-www-form-urlencoded')
    const html = String(await approve(event))
    expect(event.node.res.statusCode).toBe(400)
    expect(html).toContain('Select at least one permission.')
    expect(html).toContain(`/oauth/consent?client_id=${client.client_id}`)
  })

  it('refuses permissions the client did not request', async () => {
    const event = post(form(['contacts.write']), 'application/x-www-form-urlencoded')
    expect(String(await approve(event))).toContain('Cannot grant permissions the client did not request.')
    await expect(
      approve(
        post(JSON.stringify({ ...authorization, grantedScopes: ['contacts.write'] }), 'application/json'),
      ),
    ).rejects.toMatchObject({ statusCode: 400 })
  })
})
