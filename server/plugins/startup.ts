import { defineNitroPlugin, runTask } from 'nitropack/runtime'
import { config } from '../lib/config'
import { closePostgres } from '../lib/postgres'
import { safeError } from '../lib/db'
import { startStartupMaintenance } from '../lib/startup-maintenance'
import { stopAIWorkers } from '../lib/ai'
import { stopMailWorkers } from '../lib/mail-compose'
import { startLiveMail, stopLiveMail } from '../lib/live-mail'
import { startSocketHub, stopSocketHub } from '../lib/live-socket'
import { startNotificationWorker, stopNotificationWorker } from '../lib/notifications'
export default defineNitroPlugin(async nitro => {
  nitro.hooks.hook('close', async () => {
    await stopLiveMail()
    await stopSocketHub()
    stopAIWorkers()
    stopMailWorkers()
    await stopNotificationWorker()
    await closePostgres()
  })
  await startSocketHub()
  if (config.POSTROOM_BACKGROUND_TASKS === 'false') return
  nitro.hooks.hook('close', await startStartupMaintenance())
  await startLiveMail()
  startNotificationWorker()
  if (config.SYNC_ON_START !== 'true') return
  // Schedule via Nitro tasks. The database leases also protect against concurrent processes/reloads.
  const timer = setTimeout(async () => {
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
