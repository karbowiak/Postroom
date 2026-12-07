import { createError } from 'h3'
import { authDb } from './accounts'

export const mcpAccessOff = 'MCP access is off. Turn it on in Postroom to reconnect.'

/** Serializes credential changes for an account until the caller's transaction ends. */
export async function lockMcpAccount(accountId: string) {
  return await authDb()
    .prepare('SELECT id FROM accounts WHERE id=? AND disabled_at IS NULL FOR NO KEY UPDATE')
    .get<{ id: string }>(accountId)
}

export async function getMcpAccess(accountId: string) {
  const account = await authDb()
    .prepare('SELECT mcp_enabled FROM accounts WHERE id=? AND disabled_at IS NULL')
    .get<{ mcp_enabled: boolean }>(accountId)
  return { enabled: account?.mcp_enabled === true }
}

export async function setMcpAccess(accountId: string, enabled: boolean) {
  await authDb()
    .prepare('UPDATE accounts SET mcp_enabled=? WHERE id=? AND disabled_at IS NULL')
    .run(enabled, accountId)
  return { enabled }
}

export async function requireMcpAccess(accountId: string) {
  if (!(await getMcpAccess(accountId)).enabled) {
    throw createError({ statusCode: 403, message: mcpAccessOff })
  }
}
