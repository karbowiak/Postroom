import { authDb } from './accounts'

/** Account and administrative changes shown in the audit log. */
export type AuditAction =
  | 'user.role'
  | 'user.disable'
  | 'user.enable'
  | 'user.delete'
  | 'user.reset-link'
  | 'invite.create'
  | 'invite.revoke'
  | 'signup.change'
  | 'account.email'
  | 'account.password-reset'
  | 'oauth.revoke'
  | 'token.revoke'

export async function recordAudit(
  actorId: string | null,
  action: AuditAction,
  targetId?: string | null,
  detail = '',
) {
  await authDb()
    .prepare(
      `INSERT INTO audit_log(actor_id,actor_email,action,target_id,target_email,detail,created_at)
    VALUES(?,coalesce((SELECT email FROM accounts WHERE id=?::uuid),''),?,?,coalesce((SELECT email FROM accounts WHERE id=?::uuid),''),?,?)`,
    )
    .run(actorId, actorId, action, targetId ?? null, targetId ?? null, detail, Date.now())
}

export async function listAudit(limit = 100) {
  return await authDb()
    .prepare(
      'SELECT id,actor_email,action,target_email,detail,created_at FROM audit_log ORDER BY created_at DESC,id DESC LIMIT ?',
    )
    .all<{
      id: number
      actor_email: string
      action: AuditAction
      target_email: string
      detail: string
      created_at: number
    }>(limit)
}
