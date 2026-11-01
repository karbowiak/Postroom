import { runAccountTask } from '../../lib/account-tasks'
import { db } from '../../lib/db'
import { aiSettings, classifierRevision } from '../../lib/ai'
import { publishEvent } from '../../lib/events'
export default defineEventHandler(async event => {
  if (!(await aiSettings()).enabled) {
    throw createError({ statusCode: 409, message: 'Enable AI classification in Settings first.' })
  }
  const retried = (
    await db()
      .prepare(
        "UPDATE classification_jobs SET state='queued',attempts=0,error=NULL,available_at=? WHERE state='failed' AND revision=?",
      )
      .run(Date.now(), await classifierRevision())
  ).changes
  if (retried) await publishEvent('classification', { state: 'queued', count: retried })
  event.waitUntil(runAccountTask('ai:classify'))
  return { retried }
})
