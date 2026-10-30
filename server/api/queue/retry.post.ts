import { db } from '../../lib/db'
import { embeddingIndex } from '../../lib/embedding-config'
export default defineEventHandler(() => ({
  retried: db()
    .prepare(
      `UPDATE jobs SET state='queued',attempts=0,error=NULL,available_at=? WHERE model=? AND state='failed'`,
    )
    .run(Date.now(), embeddingIndex().key).changes,
}))
