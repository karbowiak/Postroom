import { z } from 'zod'
import { openPgpArmorLimit } from '../../../../../../shared/mail-openpgp'
import { rateLimit } from '../../../../../lib/auth'
import { limitedJson } from '../../../../../lib/request-body'
import { emailAddress } from '../../../../../lib/mail-openpgp/mime'
import { importPublicKey } from '../../../../../lib/mail-openpgp/store'

const schema = z.object({ armor: z.string().min(1).max(openPgpArmorLimit), email: emailAddress }).strict()

export default defineEventHandler(async event => {
  await rateLimit(event, 'mail-openpgp-import', 10)
  const id = positiveIntegerParam(event)
  const { armor, email } = validateInput(schema, await limitedJson(event, openPgpArmorLimit * 2))
  return await importPublicKey(id, armor, email)
})
