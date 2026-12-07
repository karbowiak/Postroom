import { listPublicKeys } from '../../../../../lib/mail-openpgp/store'

export default defineEventHandler(async event => await listPublicKeys(positiveIntegerParam(event)))
