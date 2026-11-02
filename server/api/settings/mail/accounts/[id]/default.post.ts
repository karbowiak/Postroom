import { z } from 'zod'
import { makeDefaultMailAccount } from '../../../../../lib/mail-account-settings'
/** New mail is sent from this account unless another is chosen. */
export default defineEventHandler(async event => {
  await makeDefaultMailAccount(validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id')))
  return { ok: true }
})
