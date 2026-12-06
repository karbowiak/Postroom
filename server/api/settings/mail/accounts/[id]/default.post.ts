import { makeDefaultMailAccount } from '../../../../../lib/mail-account-settings'
/** New mail is sent from this account unless another is chosen. */
export default defineEventHandler(async event => {
  await makeDefaultMailAccount(positiveIntegerParam(event))
  return { ok: true }
})
