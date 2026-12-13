// Settings fixture routes: administration. Changes that hand over or take away access need a recent
// proof of identity, as on the server (fixtures/auth.ts).
import type { Schemas } from '../../api/client'
import { requireProof } from '../auth'
import { FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import type { FixtureStore } from '../store'
import { backupArchive, day } from './context'
import type { SettingsContext } from './context'

export function adminRoutes(store: FixtureStore, context: SettingsContext): Routes {
  const { s, id, audit, user } = context
  return {
    'GET /api/admin/users': () => s().users,
    'PATCH /api/admin/users/{id}': ({ params, body }) => {
      const row = user(params.id)
      if ((body.role && body.role !== row.role) || (body.disabled != null && body.disabled !== !!row.disabled_at)) requireProof(store)
      if (row.id === s().profile.id && (body.disabled || body.role === 'user')) throw new FixtureError(409, 'You cannot disable or demote yourself.')
      if (body.role) { row.role = body.role; audit('user.role', body.role === 'admin' ? 'Administrator' : 'Member', row.email) }
      if (body.disabled != null) {
        row.disabled_at = body.disabled ? store.now : null
        if (body.disabled) row.session_count = 0
        audit(body.disabled ? 'user.disable' : 'user.enable', '', row.email)
      }
      return { ok: true }
    },
    'DELETE /api/admin/users/{id}': ({ params }) => {
      requireProof(store)
      const row = user(params.id)
      if (row.id === s().profile.id) throw new FixtureError(409, 'You cannot delete yourself.')
      s().users = s().users.filter(u => u.id !== String(params.id))
      audit('user.delete', '', row.email)
      return { ok: true }
    },
    'POST /api/admin/users/{id}/reset': ({ params, body }) => {
      requireProof(store)
      const row = user(params.id)
      // As the server: the link disconnects the user's apps unless the body turns that off.
      const does = [body?.clearTwoStep && 'Turns off two-step sign-in', body?.revokeApps !== false && 'Disconnects apps']
      audit('user.reset-link', does.filter(Boolean).join(' · '), row.email)
      return { url: `https://postroom.example/reset?token=fixture-${row.id}`, expiresAt: store.now + day }
    },
    'GET /api/admin/invites': () => s().invites,
    'POST /api/admin/invites': ({ body }) => {
      const inviteId = 'invite-' + id()
      const days = body.days ?? 7
      s().invites.unshift({
        id: inviteId, email: body.email?.trim() || null, note: body.note ?? '', role: body.role ?? 'user',
        created_at: store.now, expires_at: store.now + days * day, used_at: null, used_by_email: null,
      })
      audit('invite.create', `${body.role === 'admin' ? 'Administrator' : 'Member'}, ${days} ${days === 1 ? 'day' : 'days'}`, body.email ?? '')
      return { url: `https://postroom.example/join?invite=${inviteId}`, expiresAt: store.now + days * day }
    },
    'DELETE /api/admin/invites/{id}': ({ params }) => {
      const invite = s().invites.find(i => i.id === params.id)
      s().invites = s().invites.filter(i => i.id !== params.id)
      if (invite) audit('invite.revoke', '', invite.email ?? '')
      return { ok: true }
    },
    'GET /api/admin/settings': () => s().admin,
    'PUT /api/admin/settings': ({ body }) => {
      s().admin = { signup: body.signup }
      audit('signup.change', body.signup === 'open' ? 'Open' : 'Invite only', '')
      return s().admin
    },
    'GET /api/admin/overview': () => ({
      invites: s().invites.filter(i => !i.used_at).length,
      signup: s().admin.signup,
      queue: { done: 1240, failed: 2, queued: 0, running: 0 },
      users: {
        total: s().users.length, active: s().users.filter(u => !u.disabled_at).length,
        admins: s().users.filter(u => u.role === 'admin').length, two_step: s().users.filter(u => u.has_totp).length,
      },
    }),
    'GET /api/admin/system': () => ({
      // Up for 3 days and 4 hours.
      startedAt: Math.floor(store.now / 1000) - (3 * 86_400 + 4 * 3600),
      database: 184_320_000,
      totals: { users: s().users.length, accounts: store.mail.accounts.length + 1, messages: 18_240 },
      users: s().users.map((u, i) => ({
        id: u.id, name: u.name, email: u.email, role: u.role, disabled: !!u.disabled_at,
        mailAccounts: i === 0 ? store.mail.accounts.length : i === 1 ? 1 : 0, groupwareAccounts: i === 0 ? 2 : 0,
        messages: [14_210, 4_030, 0][i] ?? 0, items: [212, 0, 0][i] ?? 0, storage: [142_000_000, 38_500_000, 0][i] ?? 0,
      })),
    }),
    'GET /api/admin/audit': () => s().audit,
    'GET /api/admin/backups': () => s().backups,
    'POST /api/admin/backups': () => {
      // A backup copies every user's data, as on the server.
      requireProof(store)
      const backups = s().backups
      if (!backups.destinations.length) throw new FixtureError(409, 'Set a backup destination first: POSTROOM_BACKUP_DIR or POSTROOM_BACKUP_S3_URL.')
      if (backups.running) throw new FixtureError(409, 'A backup runs now.')
      // The fixture's queue runs it at once.
      const id = Math.max(0, ...backups.recent.map(run => run.id)) + 1
      const run: Schemas['BackupRun'] = {
        id, trigger: 'requested', startedAt: store.now, finishedAt: store.now + 90_000, outcome: 'succeeded',
        archive: backupArchive(store.now), size: 186_000_000, sha256: 'a'.repeat(64), failure: null,
      }
      backups.lastSuccess = run
      backups.recent = [run, ...backups.recent].slice(0, 10)
      backups.nextRunAt = store.now + day
      audit('backup.request', '', '')
      return { jobId: 9000 + id }
    },
  }
}
