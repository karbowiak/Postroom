import { createError } from 'h3'
import { authDb, digest } from './accounts'
import { recordAudit } from './audit'
import { randomToken } from './auth'
import { lockMcpAccount } from './mcp-access'
import { readScopes } from './mcp-scopes'

export async function getPersonalToken(accountId: string) {
  const row = await authDb()
    .prepare(
      'SELECT created_at,last_used_at,scopes FROM api_tokens WHERE account_id=? ORDER BY created_at DESC LIMIT 1',
    )
    .get<{ created_at: number; last_used_at: number | null; scopes: string }>(accountId)
  return row
    ? {
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
        scopes: row.scopes.split(/\s+/).filter(Boolean),
      }
    : null
}

export async function createPersonalToken(
  accountId: string,
  input: { write: boolean; send: boolean; calendarWrite: boolean; contactsWrite: boolean },
) {
  const scopes = [
    ...readScopes,
    ...(input.write || input.send ? ['mail.write'] : []),
    ...(input.send ? ['mail.send'] : []),
    ...(input.calendarWrite ? ['calendar.write'] : []),
    ...(input.contactsWrite ? ['contacts.write'] : []),
  ]
  const token = randomToken()
  await authDb()
    .transaction(async () => {
      if (!(await lockMcpAccount(accountId))) {
        throw createError({ statusCode: 401, message: 'Account is no longer available' })
      }
      await authDb().prepare('DELETE FROM api_tokens WHERE account_id=?').run(accountId)
      await authDb()
        .prepare('INSERT INTO api_tokens(token_hash,account_id,created_at,scopes) VALUES(?,?,?,?)')
        .run(digest(token), accountId, Date.now(), scopes.join(' '))
    })
    .immediate()
  return { token, scopes }
}

export async function revokePersonalToken(accountId: string) {
  return await authDb()
    .transaction(async () => {
      if (!(await lockMcpAccount(accountId))) return { revoked: false }
      const { changes } = await authDb().prepare('DELETE FROM api_tokens WHERE account_id=?').run(accountId)
      if (!changes) return { revoked: false }
      await recordAudit(accountId, 'token.revoke')
      return { revoked: true }
    })
    .immediate()
}
