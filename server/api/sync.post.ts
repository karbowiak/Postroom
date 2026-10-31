import { z } from 'zod'
import { runAccountTask } from '../lib/account-tasks'
import { safeError } from '../lib/db'
export default defineEventHandler(async event => {
  const { source } = validateInput(
    z.object({ source: z.enum(['all', 'mail', 'groupware', 'nextcloud', 'embeddings']).default('all') }),
    (await readBody(event)) || {},
  )
  const tasks =
    source === 'all'
      ? ['sync:mail', 'sync:dav', 'embeddings:process']
      : [
          source === 'mail'
            ? 'sync:mail'
            : ['groupware', 'nextcloud'].includes(source)
              ? 'sync:dav'
              : 'embeddings:process',
        ]
  for (const task of tasks) {
    event.waitUntil(runAccountTask(task).catch(error => console.error(`[${task}] ${safeError(error)}`)))
  }
  setResponseStatus(event, 202)
  return { accepted: tasks }
})
