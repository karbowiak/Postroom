import { z } from 'zod'
import { rateLimit } from '../../../../../lib/auth'
import { changeMailReporter } from '../../../../../lib/mail-render/trusted-reporter'

const change = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('pin'),
      id: z
        .string()
        .trim()
        .min(1)
        .max(255)
        .regex(/^[^\p{Cc}]+$/u)
        .toLowerCase(),
    })
    .strict(),
  z.object({ action: z.literal('reset') }).strict(),
  z.object({ action: z.literal('history'), enabled: z.boolean() }).strict(),
])

export default defineEventHandler(async event => {
  const id = positiveIntegerParam(event)
  await rateLimit(event, `mail-reporter:${id}`, 30)
  const input = validateInput(change, await readBody(event))
  return await changeMailReporter(id, input)
})
