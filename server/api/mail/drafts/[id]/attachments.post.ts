import { z } from 'zod'
import { addDraftAttachment } from '../../../../lib/mail-compose'
import { limitedJson } from '../../../../lib/request-body'
export default defineEventHandler(async event => {
  const input = validateInput(
    z
      .object({
        filename: z.string().min(1).max(200),
        contentType: z.string().max(150),
        base64: z
          .string()
          .max(14 * 1024 * 1024)
          .regex(/^[a-z\d+/]*={0,2}$/i),
      })
      .strict(),
    await limitedJson(event, 14 * 1024 * 1024),
  )
  return await addDraftAttachment(
    validateInput(z.string().uuid(), getRouterParam(event, 'id')),
    input.filename,
    input.contentType,
    Buffer.from(input.base64, 'base64'),
  )
})
