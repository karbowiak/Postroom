import { aiSettingsSchema, ollamaModels, classifyMail, ollama } from '../../../lib/ai'
import { safeError } from '../../../lib/db'
export default defineEventHandler(async event => {
  const settings = validateInput(aiSettingsSchema, await readBody(event))
  try {
    const models = await ollamaModels(settings)
    if (!models.some(model => model.name === settings.model)) {
      return {
        ok: false as const,
        models,
        error: 'Select an installed model, then test again.',
        result: null,
        runtime: null,
      }
    }
    const result = await classifyMail(
      {
        sender: 'Shop <orders@example.test>',
        subject: 'Your order is confirmed',
        text: 'Your order #123 has been paid. Receipt: 250 DKK. Delivery on Monday. This is a synthetic connection test.',
      },
      settings,
    )
    const running = await ollama('/api/ps', settings, undefined, 5000)
    const version = await ollama('/api/version', settings, undefined, 5000)
    const live = running.models?.find((model: any) => model.name === settings.model)
    const runtime = {
      version: String(version.version),
      context: Number(live?.context_length) || 0,
      allocatedMiB: Math.round((live?.size || 0) / 1048576),
      gpuMiB: Math.round((live?.size_vram || 0) / 1048576),
    }
    return { ok: true as const, models, result, error: null, runtime }
  } catch (error) {
    return { ok: false as const, models: [], error: safeError(error), result: null, runtime: null }
  }
})
