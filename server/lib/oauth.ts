import { createHash, randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import { authDb as db, digest as hash, currentAccount } from './accounts'
import { randomToken } from './auth'
import { publicUrl } from './config'
import { normalizeScopes, supportedScopes } from './mcp-scopes'
export { supportedScopes }
const transaction = async <T>(fn: () => T): Promise<T> => await db().transaction(fn).immediate()
export const readScope = 'mail.read calendar.read contacts.read'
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
  if (p.resource && p.resource !== resourceUrl) {
    throw createError({ statusCode: 400, message: 'Invalid resource' })
  }
  return { ...p, scope: normalizeScopes(p.scope), clientName: client.name }
}
export async function issueCode(p: Awaited<ReturnType<typeof validateAuthorization>>, accountId?: string) {
  accountId ??= (await currentAccount())?.id
  if (!accountId) throw createError({ statusCode: 401, message: 'Sign in to authorize MCP' })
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
async function issueTokens(clientId: string, grantId: string, accountId: string, scopes: string) {
  const access = randomToken()
  const refresh = randomToken()
  const now = Date.now()
  const insert = db().prepare(
    'INSERT INTO oauth_tokens(token_hash,kind,client_id,resource,grant_id,expires_at,account_id,scopes) VALUES(?,?,?,?,?,?,?,?)',
  )
  await insert.run(hash(access), 'access', clientId, resourceUrl, grantId, now + 3600000, accountId, scopes)
  await insert.run(
    hash(refresh),
    'refresh',
    clientId,
    resourceUrl,
    grantId,
    now + 30 * 86400000,
    accountId,
    scopes,
  )
  return {
    access_token: access,
    refresh_token: refresh,
    token_type: 'Bearer',
    expires_in: 3600,
    scope: scopes,
  }
}
export async function exchangeTokens(body: Record<string, unknown>) {
  return await transaction(async () => {
    if (typeof body.client_id !== 'string') throw createError({ statusCode: 400, message: 'invalid_client' })
    if (body.resource && body.resource !== resourceUrl) {
      throw createError({ statusCode: 400, message: 'invalid_target' })
    }
    if (body.grant_type === 'authorization_code') {
      if (
        typeof body.code !== 'string' ||
        typeof body.code_verifier !== 'string' ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier)
      ) {
        throw createError({ statusCode: 400, message: 'invalid_grant' })
      }
      const row = await db().prepare('SELECT * FROM oauth_codes WHERE code_hash=? AND expires_at>?').get<{
        client_id: string
        redirect_uri: string
        challenge: string
        account_id: string
        scopes: string
      }>(hash(body.code), Date.now())
      const challenge = createHash('sha256').update(body.code_verifier).digest('base64url')
      if (
        !row ||
        row.client_id !== body.client_id ||
        row.redirect_uri !== body.redirect_uri ||
        row.challenge !== challenge
      ) {
        throw createError({ statusCode: 400, message: 'invalid_grant' })
      }
      await db().prepare('DELETE FROM oauth_codes WHERE code_hash=?').run(hash(body.code))
      return await issueTokens(body.client_id, randomUUID(), row.account_id, row.scopes)
    }
    if (body.grant_type === 'refresh_token' && typeof body.refresh_token === 'string') {
      const row = await db()
        .prepare(`SELECT * FROM oauth_tokens WHERE token_hash=? AND kind='refresh' AND expires_at>?`)
        .get<{ client_id: string; grant_id: string; account_id: string; scopes: string }>(
          hash(body.refresh_token),
          Date.now(),
        )
      if (!row || row.client_id !== body.client_id) {
        throw createError({ statusCode: 400, message: 'invalid_grant' })
      }
      const scope = body.scope === undefined ? row.scopes : normalizeScopes(String(body.scope))
      if (scope.split(' ').some((value: string) => !row.scopes.split(' ').includes(value))) {
        throw createError({ statusCode: 400, message: 'invalid_scope' })
      }
      await db().prepare('DELETE FROM oauth_tokens WHERE grant_id=?').run(row.grant_id)
      return await issueTokens(body.client_id, row.grant_id, row.account_id, scope)
    }
    throw createError({ statusCode: 400, message: 'unsupported_grant_type' })
  })
}
