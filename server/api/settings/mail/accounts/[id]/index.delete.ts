import { removeMailAccount } from '../../../../../lib/mail-account-settings'
export default defineEventHandler(async event => {
  await removeMailAccount(positiveIntegerParam(event))
  return { ok: true }
})
