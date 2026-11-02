import { mailAccountSummaries } from '../../../../lib/mail-account-settings'
export default defineEventHandler(async () => ({ accounts: await mailAccountSummaries() }))
