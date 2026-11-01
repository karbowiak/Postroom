import { groupwarePreferenceSettings } from '../../../lib/groupware-preferences'
export default defineEventHandler(async () => await groupwarePreferenceSettings())
