import { aiSettingsSchema, saveAISettings } from '../../lib/ai'
export default defineEventHandler(async event => ({
  settings: await saveAISettings(validateInput(aiSettingsSchema, await readBody(event))),
}))
