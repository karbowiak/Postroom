import { z } from 'zod'
import { manageMailFolder } from '../../lib/mcp-imap'
import { rateLimit } from '../../lib/auth'
const folderSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), path: z.string().min(1).max(512) }),
  z.object({
    action: z.literal('rename'),
    path: z.string().min(1).max(512),
    destination: z.string().min(1).max(512),
  }),
  z.object({ action: z.literal('delete'), path: z.string().min(1).max(512) }),
])
export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-folders', 30, 60000)
  const body = validateInput(folderSchema, await readBody(event))
  return await manageMailFolder(body.action, body.path, 'destination' in body ? body.destination : undefined)
})
