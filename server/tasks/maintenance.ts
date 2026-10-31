import { defineTask } from 'nitropack/runtime'
import { db } from '../lib/db'
import { authDb, forTaskAccounts } from '../lib/accounts'
import { ensureEmbeddingIndex } from '../lib/embedding-config'
export default defineTask({
  meta: { name: 'maintenance', description: 'Expire auth records and remove orphaned vectors' },
  async run() {
    const now = Date.now()
    for (const table of ['sessions', 'oauth_codes', 'oauth_tokens']) {
      authDb().prepare(`DELETE FROM ${table} WHERE expires_at<?`).run(now)
    }
    authDb().prepare('DELETE FROM login_attempts WHERE resets_at<?').run(now)
    await forTaskAccounts(async () => {
      db()
        .prepare(`DELETE FROM ${ensureEmbeddingIndex().table} WHERE chunk_id NOT IN (SELECT id FROM chunks)`)
        .run()
      db().prepare('DELETE FROM live_events WHERE id<(SELECT MAX(id)-10000 FROM live_events)').run()
      db()
        .prepare('DELETE FROM mail_arrivals WHERE expires_at<?')
        .run(now - 7 * 86400_000)
      db().pragma('optimize')
    })
    return { result: { ok: true } }
  },
})
