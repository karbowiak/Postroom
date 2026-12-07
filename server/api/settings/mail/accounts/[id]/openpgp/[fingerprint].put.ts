import { z } from 'zod'
import { keyEmails, openPgpFingerprint, setPublicKeyEmails } from '../../../../../../lib/mail-openpgp/store'
import { limitedJson } from '../../../../../../lib/request-body'

const schema = z.object({ emails: keyEmails }).strict()

export default defineEventHandler(async event => {
  const id = positiveIntegerParam(event)
  const fingerprint = validateInput(openPgpFingerprint, getRouterParam(event, 'fingerprint'))
  const { emails } = validateInput(schema, await limitedJson(event, 8192))
  return await setPublicKeyEmails(id, fingerprint, emails)
})
