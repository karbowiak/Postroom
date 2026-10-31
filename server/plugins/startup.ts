import { defineNitroPlugin, runTask } from 'nitropack/runtime'
import { config } from '../lib/config'
import { db, safeError } from '../lib/db'
import { backfillEmbeddings } from '../lib/embedding-config'
import { stopAIWorkers } from '../lib/ai'
import { stopMailWorkers } from '../lib/mail-compose'
import { getAccount, listAccounts } from '../lib/accounts'
import { withAccount } from '../lib/account-context'
import { startLiveMail, stopLiveMail } from '../lib/live-mail'
import { startSocketHub, stopSocketHub } from '../lib/live-socket'
import { startNotificationWorker, stopNotificationWorker } from '../lib/notifications'

function prepareAccounts(prepare: () => void) {
  for (const account of listAccounts()) {
    try {
      withAccount(account.id, prepare)
    } catch (error) {
      // Account retirement can race startup in another process (including HMR).
      // Keep migration/preparation failures fatal for accounts that still exist.
      if (getAccount(account.id)) throw error
    }
  }
}

export default defineNitroPlugin(nitro => {
  nitro.hooks.hook('close', () => {
    stopLiveMail()
    stopSocketHub()
    stopAIWorkers()
    stopMailWorkers()
    stopNotificationWorker()
  })
  // Complete every account's migrations before starting listeners or workers.
  prepareAccounts(() => {
    db()
  })
  prepareAccounts(() => {
    // Model changes or enabling embeddings must backfill the existing archive as well as new mail.
    backfillEmbeddings()
    db()
      .prepare(
        `UPDATE sync_runs SET status='interrupted',finished_at=? WHERE status='running'
      AND NOT EXISTS(SELECT 1 FROM leases WHERE name=CASE source WHEN 'mail' THEN 'sync:mail' ELSE 'sync:dav' END AND expires_at>?)`,
      )
      .run(new Date().toISOString(), Date.now())
  })
  startSocketHub()
  startLiveMail()
  startNotificationWorker()
  if (config.SYNC_ON_START !== 'true') return
  // Schedule via Nitro tasks. The database leases also protect against concurrent processes/reloads.
  const timer = setTimeout(() => {
    for (const name of [
      'sync:mail',
      'sync:dav',
      'embeddings:process',
      'ai:classify',
      'mail:keywords',
      'mail:outbox',
    ]) {
      void runTask(name).catch(error => console.error(`[${name}] ${safeError(error)}`))
    }
  }, 1500)
  timer.unref()
  nitro.hooks.hook('close', () => clearTimeout(timer))
})
