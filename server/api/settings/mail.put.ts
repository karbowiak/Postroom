import { mailPreferencesSchema, saveMailPreferences } from '../../lib/mail-preferences'
export default defineEventHandler(
  async event => await saveMailPreferences(validateInput(mailPreferencesSchema, await readBody(event))),
)
