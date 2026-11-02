import { z } from 'zod'
import { removeMailAccount } from '../../../../../lib/mail-account-settings'
export default defineEventHandler(async event => {
  await removeMailAccount(validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id')))
  return { ok: true }
})
