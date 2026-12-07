import { createHash, randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import { authDb as db, digest as hash, currentAccount } from './accounts'
import { randomToken } from './auth'
import { publicUrl } from './config'
import { normalizeScopes, supportedScopes } from './mcp-scopes'
import { lockMcpAccount, requireMcpAccess } from './mcp-access'
import { findOAuthTokenGrant } from './oauth-grants'
export { supportedScopes }
const transaction = async <T>(fn: () => T): Promise<T> => await db().transaction(fn).immediate()
export const resourceUrl = `${publicUrl}/mcp`
export const authorizeSchema = z.object({
  client_id: z.string().min(1).max(256),
  redirect_uri: z.url(),
  response_type: z.literal('code'),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(2048).optional(),
  scope: z.string().optional(),
  resource: z.string().optional(),
})
export async function validateAuthorization(input: unknown) {
  const parsed = authorizeSchema.safeParse(input)
  if (!parsed.success) {
    throw createError({
      statusCode: 400,
      message: 'Invalid OAuth authorization request; S256 PKCE is required',
    })
  }
  const p = parsed.data
  const client = (await db().prepare('SELECT * FROM oauth_clients WHERE id=?').get(p.client_id)) as
    | {
        id: string
        name: string
        redirects: string
      }
    | undefined
  if (!client || !(JSON.parse(client.redirects) as string[]).includes(p.redirect_uri)) {
    throw createError({ statusCode: 400, message: 'Unknown OAuth client or redirect URI' })
  }
  if (p.resource !== undefined && p.resource !== resourceUrl) {
    throw createError({ statusCode: 400, message: 'Invalid resource' })
  }
  return { ...p, scope: normalizeScopes(p.scope), clientName: client.name }
}
export async function issueCode(p: Awaited<ReturnType<typeof validateAuthorization>>, accountId?: string) {
  accountId ??= (await currentAccount())?.id
  if (!accountId) throw createError({ statusCode: 401, message: 'Sign in to authorize MCP' })
  await requireMcpAccess(accountId)
  const code = randomToken()
  await db()
    .prepare(
      'INSERT INTO oauth_codes(code_hash,client_id,redirect_uri,challenge,resource,expires_at,account_id,scopes) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(
      hash(code),
      p.client_id,
      p.redirect_uri,
      p.code_challenge,
      resourceUrl,
      Date.now() + 120000,
      accountId,
      p.scope,
    )
  const redirect = new URL(p.redirect_uri)
  redirect.searchParams.set('code', code)
  redirect.searchParams.set('iss', publicUrl)
  if (p.state !== undefined) redirect.searchParams.set('state', p.state)
  return redirect.toString()
}
type TokenGrant = { client_id: string; account_id: string; scopes: string }
type IssuedGrant = TokenGrant & { grant_id: string; created_at: number | null; redirect_host: string | null }

async function issueTokens(grant: IssuedGrant, refreshed = false) {
  const access = randomToken()
  const refresh = randomToken()
  const now = Date.now()
  const insert = db().prepare(
    `INSERT INTO oauth_tokens(token_hash,kind,client_id,resource,grant_id,expires_at,account_id,scopes,
      created_at,redirect_host,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  )
  const tokens = [
    { token: access, kind: 'access', expiresAt: now + 3600000, lastUsedAt: null },
    { token: refresh, kind: 'refresh', expiresAt: now + 30 * 86400000, lastUsedAt: refreshed ? now : null },
  ]
  for (const token of tokens) {
    await insert.run(
      hash(token.token),
      token.kind,
      grant.client_id,
      resourceUrl,
      grant.grant_id,
      token.expiresAt,
      grant.account_id,
      grant.scopes,
      grant.created_at,
      grant.redirect_host,
      token.lastUsedAt,
    )
  }
  return {
    access_token: access,
    refresh_token: refresh,
    token_type: 'Bearer',
    expires_in: 3600,
    scope: grant.scopes,
  }
}
const tokenRequest = z.object({
  client_id: z.string().min(1).max(256),
  grant_type: z.string(),
  resource: z.unknown().optional(),
})
const authorizationCodeGrant = z.object({
  code: z.string().min(1),
  redirect_uri: z.string(),
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
})
const refreshGrant = z.object({
  refresh_token: z.string().min(1),
  scope: z.string().optional(),
})
type TokenError =
  | 'invalid_client'
  | 'invalid_request'
  | 'invalid_grant'
  | 'invalid_target'
  | 'invalid_scope'
  | 'unsupported_grant_type'
const tokenError = (message: TokenError) => createError({ statusCode: 400, message })

async function exchangeCode(clientId: string, input: unknown) {
  const parsed = authorizationCodeGrant.safeParse(input)
  if (!parsed.success) throw tokenError('invalid_grant')
  const { code, redirect_uri: redirect, code_verifier: verifier } = parsed.data
  const codeHash = hash(code)
  const row = await db()
    .prepare('SELECT * FROM oauth_codes WHERE code_hash=? AND resource=? AND expires_at>? FOR UPDATE')
    .get<TokenGrant & { redirect_uri: string; challenge: string }>(codeHash, resourceUrl, Date.now())
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  if (!row || row.client_id !== clientId || row.redirect_uri !== redirect || row.challenge !== challenge) {
    throw tokenError('invalid_grant')
  }
  await requireMcpAccess(row.account_id)
  await db().prepare('DELETE FROM oauth_codes WHERE code_hash=?').run(codeHash)
  return await issueTokens({
    client_id: clientId,
    account_id: row.account_id,
    scopes: row.scopes,
    grant_id: randomUUID(),
    created_at: Date.now(),
    redirect_host: new URL(redirect).host,
  })
}

function refreshScope(requested: string | undefined, granted: string) {
  if (requested === undefined) return granted
  const values = requested.split(/\s+/).filter(Boolean)
  if (!values.length || values.some(value => !granted.split(' ').includes(value))) {
    throw tokenError('invalid_scope')
  }
  return normalizeScopes(requested)
}

async function refreshTokens(clientId: string, input: unknown) {
  const parsed = refreshGrant.safeParse(input)
  if (!parsed.success) throw tokenError('invalid_grant')
  const tokenHash = hash(parsed.data.refresh_token)
  const grant = await findOAuthTokenGrant(tokenHash)
  if (
    grant?.kind !== 'refresh' ||
    grant.client_id !== clientId ||
    !(await lockMcpAccount(grant.account_id))
  ) {
    throw tokenError('invalid_grant')
  }
  // The refresh token may have been used or revoked while we waited for the account lock.
  const row = await db()
    .prepare(
      `SELECT client_id,account_id,scopes,grant_id,created_at,redirect_host FROM oauth_tokens
       WHERE token_hash=? AND kind='refresh' AND resource=? AND expires_at>? FOR UPDATE`,
    )
    .get<IssuedGrant>(tokenHash, resourceUrl, Date.now())
  if (!row || row.client_id !== clientId) throw tokenError('invalid_grant')
  const scope = refreshScope(parsed.data.scope, row.scopes)
  await requireMcpAccess(row.account_id)
  await db()
    .prepare('DELETE FROM oauth_tokens WHERE account_id=? AND grant_id=?')
    .run(row.account_id, row.grant_id)
  return await issueTokens({ ...row, scopes: scope }, true)
}

export async function exchangeTokens(body: unknown) {
  const request = tokenRequest.safeParse(body)
  if (!request.success) {
    throw tokenError(request.error.issues[0]?.path[0] === 'client_id' ? 'invalid_client' : 'invalid_request')
  }
  const { client_id: clientId, grant_type: grant, resource } = request.data
  if (resource !== undefined && resource !== resourceUrl) throw tokenError('invalid_target')
  if (grant === 'authorization_code') return await transaction(() => exchangeCode(clientId, body))
  if (grant === 'refresh_token') return await transaction(() => refreshTokens(clientId, body))
  throw tokenError('unsupported_grant_type')
}
