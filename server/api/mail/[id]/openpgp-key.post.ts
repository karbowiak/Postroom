import { z } from 'zod'
import { rateLimit } from '../../../lib/auth'
import { limitedJson } from '../../../lib/request-body'
import { emailAddress } from '../../../lib/mail-openpgp/mime'
import { importMailKeyAttachment } from '../../../lib/mail-openpgp/service'
import { openPgpFingerprint } from '../../../lib/mail-openpgp/store'

const schema = z
  .object({
    part: z
      .string()
      .max(48)
      .regex(/^\d+(?:\.\d+)*$/),
    fingerprint: openPgpFingerprint,
    email: emailAddress,
  })
  .strict()

export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-openpgp-import', 10)
  const id = positiveIntegerParam(event)
  const { part, fingerprint, email } = validateInput(schema, await limitedJson(event, 4096))
  return await importMailKeyAttachment(id, part, fingerprint, email)
})
