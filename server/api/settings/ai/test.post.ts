import { aiSettingsSchema, ollamaModels, classifyMail, ollama } from '../../../lib/ai'
import { providerModels } from '../../../lib/ai-provider'
import { safeError } from '../../../lib/db'
const sample = {
  sender: 'Shop <orders@example.test>',
  subject: 'Your order is confirmed',
  text: 'Your order #123 has been paid. Receipt: 250 DKK. Delivery on Monday. This is a synthetic connection test.',
}
type Running = {
  models?: {
    name: string
    context_length?: number
    size?: number
    size_vram?: number
  }[]
}
async function ollamaRuntime(settings: { baseUrl: string; model: string }) {
  const running = await ollama('/api/ps', settings, undefined, 5000)
  const version = await ollama('/api/version', settings, undefined, 5000)
  const live = (running as Running).models?.find(model => model.name === settings.model)
  return {
    version: String(version.version),
    context: Number(live?.context_length) || 0,
    allocatedMiB: Math.round((live?.size || 0) / 1048576),
    gpuMiB: Math.round((live?.size_vram || 0) / 1048576),
  }
}
export default defineEventHandler(async event => {
  const settings = validateInput(aiSettingsSchema, await readBody(event))
  try {
    const models =
      settings.provider === 'ollama'
        ? await ollamaModels(settings)
        : await providerModels(undefined, true, settings.engine === 'decision' ? 'decision' : 'models')
    if (!models.some(model => model.id === settings.model)) {
      return {
        ok: false as const,
        error: 'Select an available model, then test again.',
        result: null,
        runtime: null,
      }
    }
    const result = await classifyMail(sample, settings, 'test')
    const runtime = settings.provider === 'ollama' ? await ollamaRuntime(settings) : null
    return { ok: true as const, result, error: null, runtime }
  } catch (error) {
    return { ok: false as const, error: safeError(error), result: null, runtime: null }
  }
})
