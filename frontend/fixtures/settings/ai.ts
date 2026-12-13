// Settings fixture routes: AI configuration, status, models, test, and embeddings rebuild.
import { FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import type { FixtureStore } from '../store'
import { fixtureModels } from './context'
import type { SettingsContext } from './context'

export function aiRoutes(store: FixtureStore, context: SettingsContext): Routes {
  const { s } = context
  return {
    'GET /api/configuration/ai/tagging': () => s().classifier,
    'PATCH /api/configuration/ai/tagging': ({ body }) => {
      const next = { ...s().classifier, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) }
      if (next.enabled && !next.model.trim()) throw new FixtureError(422, 'Choose a model first.')
      if (next.threshold < 0 || next.threshold > 1) throw new FixtureError(422, 'The threshold is between 0 and 1.')
      s().classifier = next
      return next
    },
    'GET /api/ai/tagging/status': () => ({
      generation: 1,
      review: store.mail.messages.filter(m => m.tags.some(t => t.state === 'suggested')).length,
    }),
    'GET /api/configuration/ai/highlights': () => s().highlights,
    'PATCH /api/configuration/ai/highlights': ({ body }) => {
      const nextEnabled = body.enabled ?? s().highlights.enabled
      const chatModel = 'chatModel' in body ? (body.chatModel?.trim() || null) : s().highlights.chatModel
      if (nextEnabled && !s().classifier.model.trim() && !chatModel) throw new FixtureError(409, 'Save an approved AI tagging model first.')
      if (nextEnabled && s().classifier.engine === 'decision' && !chatModel) {
        throw new FixtureError(409, 'Save an approved AI tagging chat model, or choose a chat model for highlights.')
      }
      s().highlights = {
        enabled: nextEnabled,
        mode: body.mode ?? s().highlights.mode,
        chatModel,
      }
      return s().highlights
    },
    'GET /api/configuration/ai/provider': () => s().connection,
    'PATCH /api/configuration/ai/provider': ({ body }) => {
      if (body.baseUrl === '') {
        s().connection = { ...s().connection, configured: false, baseUrl: '', host: '', hasKey: false, keyHint: '' }
        return s().connection
      }
      const url = (body.baseUrl ?? s().connection.baseUrl).trim()
      if (!/^https:\/\//.test(url)) throw new FixtureError(422, 'Use the provider’s https:// address.')
      if (!body.key && !s().connection.hasKey) throw new FixtureError(422, 'Enter the API key.')
      const host = url.replace(/^https:\/\//, '').split('/')[0]!
      s().connection = {
        ...s().connection, configured: true, baseUrl: url, host,
        hasKey: true, keyHint: body.key ? '…' + body.key.slice(-4) : s().connection.keyHint,
      }
      return s().connection
    },
    'GET /api/ai/models': ({ query }) => {
      const kind = query.kind
      if (query.provider === 'openai' && !s().connection.configured && !query.baseUrl) return { models: [], error: 'Connect an AI provider first.' }
      return { models: fixtureModels.filter(m => !kind || kind === 'any' || m.kind === kind || (kind === 'decision' && m.kind === 'chat')), error: null }
    },
    'POST /api/ai/test': ({ body }) => {
      if (!body.model.trim()) throw new FixtureError(422, 'Choose a model first.')
      const [first, second] = store.mail.tags
      return { tags: [first, second].filter(Boolean).map((t, i) => ({ tagId: t!.id, score: i ? 0.42 : 0.88, reason: `The synthetic sample mentions ${t!.name.toLowerCase()}.` })) }
    },
    'GET /api/configuration/ai/embeddings': () => s().embeddings,
    'PATCH /api/configuration/ai/embeddings': ({ body }) => {
      const next = { ...s().embeddings, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) }
      if (next.enabled && !next.model.trim()) throw new FixtureError(422, 'Choose an embedding model.')
      if (next.dimensions < 32 || next.dimensions > 4096) throw new FixtureError(422, 'Dimensions must be between 32 and 4096.')
      s().embeddings = next
      return next
    },
    'GET /api/ai/embeddings/status': () => ({
      generation: 1,
      queue: { done: s().embeddings.enabled ? 1180 : 0, failed: 0, queued: 0, retry: 0, running: 0 },
      corpus: { chunks: 3_420, tokens: 1_284_000 },
      pace: { queued: 0, samples: 0, itemsPerRequest: null, msPerRequest: null },
    }),
    'POST /api/ai/embeddings/rebuild': () => ({ settings: s().embeddings, rebuilt: true, queued: 3_420 }),
  }
}
