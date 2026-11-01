import { z } from 'zod'
import { aiSettings, ollamaModels, ollamaUrlSchema } from '../../../lib/ai'
import { providerModels } from '../../../lib/ai-provider'
import { safeError } from '../../../lib/db'
import type { ProviderModel } from '../../../../shared/ai-providers'
const querySchema = z.object({
  provider: z.enum(['ollama', 'openai']).default('ollama'),
  kind: z.enum(['chat', 'decision', 'embedding', 'any']).default('any'),
  baseUrl: ollamaUrlSchema.optional(),
  fresh: z.coerce.boolean().default(false),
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
export default defineEventHandler(async event => {
  const query = validateInput(querySchema, getQuery(event))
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
})
