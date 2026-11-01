import { defineNitroPlugin } from 'nitropack/runtime'
import { config } from '../lib/config'
import { closePostgres } from '../lib/postgres'
import { safeError } from '../lib/db'
import { startStartupMaintenance } from '../lib/startup-maintenance'
import { stopAIWorkers } from '../lib/ai'
import { stopMailWorkers } from '../lib/mail-compose'
import { startLiveMail, stopLiveMail } from '../lib/live-mail'
import { startSocketHub, stopSocketHub } from '../lib/live-socket'
import { startNotificationWorker, stopNotificationWorker } from '../lib/notifications'
import { startQueueWorker, type QueueWorker } from '../lib/job-queue'
import { databaseReady } from '../lib/database-ready'
import { scheduleDueJobs } from '../lib/background-jobs'
export default defineNitroPlugin(async nitro => {
  const queue: { worker?: QueueWorker } = {}
  nitro.hooks.hook('close', async () => {
    await queue.worker?.stop()
    await stopLiveMail()
    await stopSocketHub()
    stopAIWorkers()
    stopMailWorkers()
    await stopNotificationWorker()
    await closePostgres()
  })
  // Nothing touches the database before it is migrated and upgraded.
  await databaseReady
  await startSocketHub()
  if (config.POSTROOM_BACKGROUND_TASKS === 'false') return
  nitro.hooks.hook('close', await startStartupMaintenance())
  await startLiveMail()
  startNotificationWorker()
  // Workers in every process share one PostgreSQL queue; the minute scheduler only queues due work.
  queue.worker = await startQueueWorker({ concurrency: config.POSTROOM_QUEUE_CONCURRENCY })
  if (config.SYNC_ON_START !== 'true') return
  const timer = setTimeout(
    () => void scheduleDueJobs().catch(error => console.error(`[queue:schedule] ${safeError(error)}`)),
    1500,
  )
  timer.unref()
  nitro.hooks.hook('close', () => clearTimeout(timer))
})
