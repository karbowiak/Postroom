import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { bearerIdentity } from '../server/lib/auth'
import { listAudit } from '../server/lib/audit'
import { setMcpAccess } from '../server/lib/mcp-access'
import { exchangeTokens, issueCode, resourceUrl, validateAuthorization } from '../server/lib/oauth'
import { registerOAuthClient } from '../server/lib/oauth-clients'
import { listOAuthGrants, revokeOAuthGrant } from '../server/lib/oauth-grants'
import { createPersonalToken, getPersonalToken, revokePersonalToken } from '../server/lib/personal-token'
import { createTestAccount } from './helpers/accounts'
import { requestEvent } from './helpers/http'

async function account(name: string) {
  const user = await createTestAccount({ host: 'mail.example.test', port: 993, user: name, password: '' })
  await setMcpAccess(user.id, true)
  return user
}

const owner = await account('credential-owner@example.test')
const other = await account('credential-other@example.test')
const redirect = 'http://127.0.0.1:41234/callback?state=private'
const client = await registerOAuthClient({ client_name: 'Local client', redirect_uris: [redirect] })
if (!client.client_id) throw new Error('The OAuth test client could not be registered')
const clientId = client.client_id
const verifier = 'v'.repeat(64)

async function authorize(accountId: string) {
  const authorization = await validateAuthorization({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: 'mail.read calendar.read',
  })
  const code = new URL(await issueCode(authorization, accountId)).searchParams.get('code')
  return await exchangeTokens({
    client_id: clientId,
    grant_type: 'authorization_code',
    redirect_uri: redirect,
    code_verifier: verifier,
    code,
  })
}

const refresh = (token: string) =>
  exchangeTokens({ client_id: clientId, grant_type: 'refresh_token', refresh_token: token })
const authenticate = (token: string) =>
  bearerIdentity(requestEvent(new Request(resourceUrl, { headers: { authorization: `Bearer ${token}` } })))

describe('MCP credentials', () => {
  it('lists only the owner’s OAuth grant metadata and revokes both tokens for the selected grant', async () => {
    const first = await authorize(owner.id)
    const second = await authorize(other.id)
    const grants = await listOAuthGrants(owner.id)
    expect(grants).toEqual([
      {
        id: expect.any(String),
        name: 'Local client',
        redirectHost: '127.0.0.1:41234',
        scopes: ['calendar.read', 'mail.read'],
        createdAt: expect.any(Number),
        lastUsedAt: null,
        expiresAt: expect.any(Number),
      },
    ])
    const grant = grants[0]!
    expect(await listOAuthGrants(other.id)).toHaveLength(1)
    expect(await revokeOAuthGrant(other.id, grant.id)).toEqual({ revoked: false })
    expect(await authenticate(first.access_token)).toBe(true)
    expect(await listOAuthGrants(owner.id)).toEqual([{ ...grant, lastUsedAt: expect.any(Number) }])
    const rotated = await refresh(first.refresh_token)
    expect(await listOAuthGrants(owner.id)).toEqual([
      { ...grant, expiresAt: expect.any(Number), lastUsedAt: expect.any(Number) },
    ])
    expect(await revokeOAuthGrant(owner.id, grant.id)).toEqual({ revoked: true })
    expect(await listOAuthGrants(owner.id)).toEqual([])
    expect(await authenticate(rotated.access_token)).toBe(false)
    await expect(refresh(rotated.refresh_token)).rejects.toMatchObject({ message: 'invalid_grant' })
    expect(await authenticate(second.access_token)).toBe(true)
    expect(await listAudit()).toContainEqual(
      expect.objectContaining({ action: 'oauth.revoke', actor_email: owner.email, detail: 'Local client' }),
    )
  })

  it('leaves no credentials when refresh and revocation run concurrently', async () => {
    const concurrent = await account('credential-concurrent@example.test')
    const original = await authorize(concurrent.id)
    const [grant] = await listOAuthGrants(concurrent.id)
    const [rotation, revoked] = await Promise.allSettled([
      refresh(original.refresh_token),
      revokeOAuthGrant(concurrent.id, grant!.id),
    ])
    expect(revoked).toEqual({ status: 'fulfilled', value: { revoked: true } })
    expect(await listOAuthGrants(concurrent.id)).toEqual([])
    if (rotation.status === 'fulfilled') {
      expect(await authenticate(rotation.value.access_token)).toBe(false)
      await expect(refresh(rotation.value.refresh_token)).rejects.toMatchObject({ message: 'invalid_grant' })
    } else {
      expect(rotation.reason).toMatchObject({ message: 'invalid_grant' })
    }
  })

  it('returns only personal token metadata and revokes only the owner’s token', async () => {
    const permissions = { write: false, send: true, calendarWrite: false, contactsWrite: false }
    const first = await createPersonalToken(owner.id, permissions)
    expect(await getPersonalToken(other.id)).toBeNull()
    const second = await createPersonalToken(other.id, { ...permissions, send: false })
    expect(await getPersonalToken(owner.id)).toEqual({
      scopes: ['mail.read', 'calendar.read', 'contacts.read', 'mail.write', 'mail.send'],
      createdAt: expect.any(Number),
      lastUsedAt: null,
    })
    expect(await authenticate(first.token)).toBe(true)
    expect(await getPersonalToken(owner.id)).toMatchObject({ lastUsedAt: expect.any(Number) })
    expect(await revokePersonalToken(owner.id)).toEqual({ revoked: true })
    expect(await revokePersonalToken(owner.id)).toEqual({ revoked: false })
    expect(await getPersonalToken(owner.id)).toBeNull()
    expect(await authenticate(first.token)).toBe(false)
    expect(await authenticate(second.token)).toBe(true)
    expect(await listAudit()).toContainEqual(
      expect.objectContaining({ action: 'token.revoke', actor_email: owner.email }),
    )
  })
})
