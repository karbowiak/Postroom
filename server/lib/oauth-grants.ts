import { authDb, digest } from './accounts'
import { recordAudit } from './audit'
import { lockMcpAccount } from './mcp-access'

export async function listOAuthGrants(accountId: string) {
  const grants = await authDb()
    .prepare(
      `SELECT t.grant_id,c.name,MAX(t.scopes) AS scopes,MAX(t.expires_at) AS expires_at,
         MAX(t.created_at) AS created_at,MAX(t.redirect_host) AS redirect_host,MAX(t.last_used_at) AS last_used_at
       FROM oauth_tokens t LEFT JOIN oauth_clients c ON c.id=t.client_id
       WHERE t.account_id=? AND t.expires_at>?
       GROUP BY t.grant_id,c.name ORDER BY expires_at DESC,t.grant_id`,
    )
    .all<{
      grant_id: string
      name: string | null
      redirect_host: string | null
      scopes: string
      created_at: number | null
      last_used_at: number | null
      expires_at: number
    }>(accountId, Date.now())

  return grants.map(grant => ({
    id: grant.grant_id,
    name: grant.name || 'MCP client',
    redirectHost: grant.redirect_host,
    scopes: grant.scopes.split(/\s+/).filter(Boolean),
    createdAt: grant.created_at,
    lastUsedAt: grant.last_used_at,
    expiresAt: grant.expires_at,
  }))
}

export function findOAuthTokenGrant(tokenHash: string) {
  return authDb()
    .prepare('SELECT grant_id,account_id,client_id,kind FROM oauth_tokens WHERE token_hash=?')
    .get<{ grant_id: string; account_id: string; client_id: string; kind: string }>(tokenHash)
}

export async function revokeOAuthGrant(accountId: string, grantId: string) {
  return await authDb()
    .transaction(async () => {
      if (!(await lockMcpAccount(accountId))) return { revoked: false }
      const grant = await authDb()
        .prepare(
          `DELETE FROM oauth_tokens t WHERE t.account_id=? AND t.grant_id=?
           RETURNING (SELECT name FROM oauth_clients WHERE id=t.client_id) AS name`,
        )
        .get<{ name: string | null }>(accountId, grantId)
      if (!grant) return { revoked: false }
      await recordAudit(accountId, 'oauth.revoke', null, grant.name || 'MCP client')
      return { revoked: true }
    })
    .immediate()
}

export async function revokeOAuthToken(token: string) {
  const row = await findOAuthTokenGrant(digest(token))
  if (!row) return null
  await revokeOAuthGrant(row.account_id, row.grant_id)
  return { clientId: row.client_id, kind: row.kind }
}
