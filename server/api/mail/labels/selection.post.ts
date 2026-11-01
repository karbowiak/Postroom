import { z } from 'zod'
import { selectionTags } from '../../../lib/tags'
export default defineEventHandler(
  async event =>
    await selectionTags(
      validateInput(
        z.object({ messageIds: z.array(z.number().int().positive()).min(1).max(100) }).strict(),
        await readBody(event),
      ).messageIds,
    ),
)
