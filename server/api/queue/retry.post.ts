import { db } from '../../lib/db'
import { embeddingIndex } from '../../lib/embedding-config'
import { publishEvent } from '../../lib/events'
export default defineEventHandler(async () => {
  const retried = (
    await db()
      .prepare(
        `UPDATE jobs SET state='queued',attempts=0,error=NULL,available_at=? WHERE model=? AND state='failed'`,
      )
      .run(Date.now(), (await embeddingIndex()).key)
  ).changes
  if (retried) await publishEvent('embeddings', { state: 'queued', count: retried })
  return { retried }
})
