import { defineTask } from 'nitropack/runtime'
import { databaseReady } from '../lib/database-ready'
import { db } from '../lib/db'
import { authDb, forTaskAccounts } from '../lib/accounts'
import { recoverSyncRuns } from '../lib/sync-runs'
import { expireAIRequests } from '../lib/ai-usage'
import { pruneJobs, recoverExpiredJobs } from '../lib/job-queue'
import { expireChallenges } from '../lib/users'
import { pruneWork } from '../lib/work-items'
import { pruneTriage } from '../lib/mail-triage'
export default defineTask({
  meta: {
    name: 'maintenance',
    description: 'Expire auth records, recover stalled work and prune old queue, AI and live data',
  },
  async run() {
    await databaseReady
    const now = Date.now()
    for (const table of ['sessions', 'oauth_codes', 'oauth_tokens']) {
      await authDb().prepare(`DELETE FROM ${table} WHERE expires_at<?`).run(now)
    }
    await authDb().prepare('DELETE FROM login_attempts WHERE resets_at<?').run(now)
    await recoverExpiredJobs(now)
    await pruneJobs(now)
    await expireChallenges()
    await authDb()
      .prepare('DELETE FROM password_resets WHERE expires_at<?')
      .run(now - 30 * 86400000)
    await authDb()
      .prepare('DELETE FROM invites WHERE used_at IS NULL AND expires_at<?')
      .run(now - 30 * 86400000)
    await forTaskAccounts(async () => {
      await recoverSyncRuns()
      await expireAIRequests(now)
      await db().prepare('DELETE FROM live_events WHERE id<(SELECT MAX(id)-10000 FROM live_events)').run()
      await db()
        .prepare('DELETE FROM mail_arrivals WHERE expires_at<?')
        .run(now - 7 * 86400000)
      await pruneWork(now)
      await pruneTriage(now)
      // PostgreSQL autovacuum maintains statistics and reclaims dead rows independently.
    })
    return { result: { ok: true } }
  },
})
