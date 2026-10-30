import { runAccountTask } from '../../lib/account-tasks'
import { db } from '../../lib/db'
import { aiSettings, classifierRevision } from '../../lib/ai'
export default defineEventHandler(event => {
  if (!aiSettings().enabled) {
    throw createError({ statusCode: 409, message: 'Enable AI classification in Settings first.' })
  }
  const retried = db()
    .prepare(
      "UPDATE classification_jobs SET state='queued',attempts=0,error=NULL,available_at=? WHERE state='failed' AND revision=?",
    )
    .run(Date.now(), classifierRevision()).changes
  event.waitUntil(runAccountTask('ai:classify'))
  return { retried }
})
