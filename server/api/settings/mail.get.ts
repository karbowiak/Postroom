import { mailPreferences } from '../../lib/mail-preferences'
export default defineEventHandler(async () => await mailPreferences())
