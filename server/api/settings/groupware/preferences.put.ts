import { groupwarePreferencesSchema, saveGroupwarePreferences } from '../../../lib/groupware-preferences'
export default defineEventHandler(async event =>
  saveGroupwarePreferences(validateInput(groupwarePreferencesSchema, await readBody(event))),
)
