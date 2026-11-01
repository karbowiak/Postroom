import { mailActionHistory } from '../../lib/mail-actions'
export default defineEventHandler(async () => ({ actions: await mailActionHistory() }))
