import { openPgpFingerprint, removePublicKey } from '../../../../../../lib/mail-openpgp/store'

export default defineEventHandler(async event => {
  const fingerprint = validateInput(openPgpFingerprint, getRouterParam(event, 'fingerprint'))
  return await removePublicKey(positiveIntegerParam(event), fingerprint)
})
