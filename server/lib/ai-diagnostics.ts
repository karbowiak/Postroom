import { z } from 'zod'
import { aiSettings, classifyMail, type AISettings } from './ai'
import { ollama, ollamaModels, ollamaUrlSchema } from './ollama'
import { providerModels } from './ai-provider'
import { safeError } from './db'
import type { ProviderModel } from '../../shared/ai-providers'
import type { OllamaModels } from '../../shared/ollama'
export const modelListQuery = z.object({
  provider: z.enum(['ollama', 'openai']).default('ollama'),
  kind: z.enum(['chat', 'decision', 'embedding', 'any']).default('any'),
  baseUrl: ollamaUrlSchema.optional(),
  fresh: z
    .enum(['true', 'false'])
    .transform(value => value === 'true')
    .default(false),
})
/** Requesty's dedicated lists first; other providers mix every kind into /models. */
async function remoteList(kind: 'decision' | 'embedding', fresh: boolean) {
  const listed = await providerModels(undefined, fresh, kind)
  if (listed.length || kind === 'decision') return listed
  return (await providerModels(undefined, fresh)).filter(model => model.kind === 'embedding')
}
/** Requesty's main list also names its decision models, which reject chat requests, so drop them. */
async function chatList(kind: 'chat' | 'any', fresh: boolean) {
  const [models, decision] = await Promise.all([
    providerModels(undefined, fresh),
    providerModels(undefined, fresh, 'decision'),
  ])
  const skip = new Set(decision.map(model => model.id))
  return models.filter(model => !skip.has(model.id) && (kind === 'any' || model.kind === kind))
}
export async function listAIModels(query: z.infer<typeof modelListQuery>) {
  try {
    const models: ProviderModel[] =
      query.provider === 'ollama'
        ? await ollamaModels({ baseUrl: query.baseUrl || (await aiSettings()).baseUrl }, query.kind)
        : query.kind === 'decision' || query.kind === 'embedding'
          ? await remoteList(query.kind, query.fresh)
          : await chatList(query.kind, query.fresh)
    return { models, error: null }
  } catch (error) {
    return { models: [] as ProviderModel[], error: safeError(error) }
  }
}
const sample = {
  sender: 'Shop <orders@example.test>',
  subject: 'Your order is confirmed',
  text: 'Your order #123 has been paid. Receipt: 250 DKK. Delivery on Monday. This is a synthetic connection test.',
}
async function ollamaRuntime(settings: { baseUrl: string; model: string }) {
  const [running, version] = await Promise.all([
    ollama<OllamaModels>('/api/ps', settings, undefined, 5000),
    ollama<{ version: string }>('/api/version', settings, undefined, 5000),
  ])
  const live = running.models?.find(model => model.name === settings.model)
  return {
    version: String(version.version),
    context: Number(live?.context_length) || 0,
    allocatedMiB: Math.round((live?.size || 0) / 1048576),
    gpuMiB: Math.round((live?.size_vram || 0) / 1048576),
  }
}
export async function testAISettings(settings: AISettings) {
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
}
