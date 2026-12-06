import { saveGroupwareAccountSettings } from '../../../../../lib/groupware-account-settings'
export default defineEventHandler(event => saveGroupwareAccountSettings(event, positiveIntegerParam(event)))
