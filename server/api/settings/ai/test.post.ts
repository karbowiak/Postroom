import { aiSettingsSchema } from '../../../lib/ai'
import { testAISettings } from '../../../lib/ai-diagnostics'
export default defineEventHandler(async event =>
  testAISettings(validateInput(aiSettingsSchema, await readBody(event))),
)
