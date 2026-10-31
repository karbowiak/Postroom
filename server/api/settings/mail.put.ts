import { mailPreferencesSchema, saveMailPreferences } from '../../lib/mail-preferences'
export default defineEventHandler(async event =>
  saveMailPreferences(validateInput(mailPreferencesSchema, await readBody(event))),
)
