import { aiSettingsSchema, saveAISettings } from '../../lib/ai'
export default defineEventHandler(async event => ({
  settings: saveAISettings(validateInput(aiSettingsSchema, await readBody(event))),
}))
