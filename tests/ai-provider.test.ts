import { defineEventHandler, getQuery } from 'h3'
import * as provider from '../server/lib/ai-provider'
import { validateInput } from '../server/utils/validation'
import { requestEvent } from './helpers/http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../server/lib/db'
import { credentials } from '../server/lib/accounts'
import {
  aiConnectionSettings,
  clearAIConnection,
  normalizeModel,
  providerModels,
  remote,
  saveAIConnection,
  stopRemoteAI,
} from '../server/lib/ai-provider'
import { aiUsageSummary } from '../server/lib/ai-usage'
import { aiSettings, aiSettingsSchema, classifyMail, saveAISettings } from '../server/lib/ai'
import { embeddingIndex, embeddingSettings, embeddingSettingsSchema } from '../server/lib/embedding-config'
import { embed } from '../server/lib/embeddings'
import { listTags, saveTag } from '../server/lib/tags'
import {
  byValue,
  embeddingModelFacts,
  modelBenchmark,
  privacyFacts,
  readableCharacters,
  valueFrontier,
} from '../shared/ai-providers'
const KEY = 'rqsty-sk-test-key-1234'
const requestyModel = {
  id: 'google/gemini-2.5-flash-lite',
  api: 'chat',
  input_price: 1e-7,
  output_price: 4e-7,
  context_window: 1048576,
  supports_output_json_schema: true,
  data_retention: false,
  data_retention_days: 0,
  data_used_for_training: false,
  geolocation: 'eu',
  privacy_comments: 'N/A',
  description: 'Fast and cheap.',
}
type Body = {
  model?: string
  questions?: Record<string, { type: string }>
  state?: { body: string }
  response_format?: { type: string; json_schema: { schema: { $schema?: string } } }
  messages?: { content: string }[]
}
type Call = {
  url: string
  headers: Record<string, string>
  body: Body
}
let calls: Call[] = []
function stubProvider(reply: (url: string, body: Body) => unknown) {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit = {}) => {
      const body = options.body ? JSON.parse(String(options.body)) : undefined
      calls.push({ url, headers: (options.headers || {}) as Record<string, string>, body })
      if (url.endsWith('/models')) return new Response(JSON.stringify({ data: [requestyModel] }))
      return new Response(JSON.stringify(reply(url, body)))
    }),
  )
}
beforeEach(async () => {
  await db().exec('DELETE FROM ai_requests')
  await clearAIConnection()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
describe('provider models', () => {
  it('reads the current Ollama origins and falls back to the loopback defaults', () => {
    try {
      vi.stubEnv('POSTROOM_OLLAMA_ORIGINS', 'http://ollama.internal:11434')
      expect(provider.approvedAIOrigins()).toContain('http://ollama.internal:11434')
      vi.stubEnv('POSTROOM_OLLAMA_ORIGINS', '')
      const defaults = provider.approvedAIOrigins()
      expect(defaults).toContain('http://127.0.0.1:11434')
      expect(defaults).not.toContain('http://ollama.internal:11434')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('reads Requesty prices and privacy facts, and OpenRouter pricing strings', () => {
    expect(normalizeModel(requestyModel)).toMatchObject({
      kind: 'chat',
      inputPrice: 0.1,
      outputPrice: 0.4,
      context: 1048576,
      structured: true,
      retains: false,
      training: false,
      region: 'eu',
      privacy: null,
    })
    expect(
      normalizeModel({
        id: 'openai/gpt-x',
        pricing: { prompt: '0.0000025', completion: '0.00001' },
        context_length: 128000,
        supported_parameters: ['structured_outputs'],
      }),
    ).toMatchObject({ inputPrice: 2.5, outputPrice: 10, structured: true, retains: null, training: null })
    expect(normalizeModel({ id: 'text-embedding-3-small' }).kind).toBe('embedding')
    expect(privacyFacts(normalizeModel(requestyModel)).map(fact => fact.label)).toEqual([
      'Zero retention',
      'No training',
      'EU',
    ])
    expect(
      privacyFacts({ retains: true, retentionDays: 30, training: true, region: 'global' }).map(f => f.label),
    ).toEqual(['Kept 30 days', 'Trains on data'])
  })
})
describe('embedding models', () => {
  it('reads Requesty embedding prices and attaches published scores across providers', async () => {
    const model = normalizeModel({
      id: 'nebius/Qwen/Qwen3-Embedding-8B',
      api: 'embedding',
      pricing: { input_text: 1e-8 },
      data_retention: false,
    })
    expect(model).toMatchObject({ kind: 'embedding', inputPrice: 0.01, score: 70.58, dimensions: 4096 })
    expect(embeddingModelFacts('azure/openai/text-embedding-3-large@francecentral')).toMatchObject({
      score: 58.93,
    })
    expect(embeddingModelFacts('vertex/google/gemini-embedding-2')).toBeNull()
    expect(modelBenchmark('decision', 'cloudflare/clef')).toEqual({ score: 94.3, benchmark: 'Banking77' })
    expect(normalizeModel({ id: 'cloudflare/clef-flash', api: 'decision' }).context).toBe(24576)
    expect(readableCharacters(65536, 6)).toBeGreaterThan(200000)
    const settings = await aiSettings()
    expect(
      aiSettingsSchema.safeParse({ ...settings, provider: 'openai', maxCharacters: 96000 }).success,
    ).toBe(true)
    expect(
      aiSettingsSchema.safeParse({ ...settings, provider: 'ollama', maxCharacters: 24000 }).success,
    ).toBe(false)
    expect(modelBenchmark('decision', 'melious/clef-flash')).toBeNull()
    expect(modelBenchmark('decision', 'perplexity/pplx-decider-v1.1-27b')).toBeNull()
    expect(modelBenchmark('embedding', 'nebius/Qwen/Qwen3-Embedding-8B')).toMatchObject({
      benchmark: 'MMTEB',
    })
  })
  it('ranks the value frontier first, then by score, then unscored by price', () => {
    const models = [
      { id: 'pricey-best', inputPrice: 0.15, score: 70 },
      { id: 'cheap-good', inputPrice: 0.01, score: 68 },
      { id: 'dominated', inputPrice: 0.13, score: 59 },
      { id: 'unscored-cheap', inputPrice: 0.005, score: null },
      { id: 'unscored', inputPrice: 0.02, score: null },
    ]
    expect([...valueFrontier(models)].map(model => model.id)).toEqual(['pricey-best', 'cheap-good'])
    expect(byValue(models).map(model => model.id)).toEqual([
      'cheap-good',
      'pricey-best',
      'dominated',
      'unscored-cheap',
      'unscored',
    ])
  })
})
describe('provider connection', () => {
  it('stores the key encrypted, never returns it, and keeps it only for the same host', async () => {
    stubProvider(() => ({}))
    await saveAIConnection({ baseUrl: 'https://router.requesty.ai/v1/', apiKey: KEY })
    expect(calls[0]!.url).toBe('https://router.requesty.ai/v1/models')
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${KEY}`)
    expect((await credentials()).ai).toEqual({ baseUrl: 'https://router.requesty.ai/v1', apiKey: KEY })
    const settings = await aiConnectionSettings()
    expect(JSON.stringify(settings)).not.toContain(KEY)
    expect(settings).toMatchObject({
      configured: true,
      hasKey: true,
      keyHint: '…1234',
      host: 'router.requesty.ai',
    })
    // A blank key keeps the saved one for the same host…
    await saveAIConnection({ baseUrl: 'https://router.requesty.ai/v1' })
    expect((await credentials()).ai!.apiKey).toBe(KEY)
    // …but never follows the address to another host.
    await expect(saveAIConnection({ baseUrl: 'https://openrouter.ai/api/v1' })).rejects.toMatchObject({
      statusCode: 400,
    })
    expect((await credentials()).ai!.baseUrl).toBe('https://router.requesty.ai/v1')
  })
  it('refuses hosts the instance has not approved and plain http', async () => {
    stubProvider(() => ({}))
    for (const baseUrl of [
      'https://evil.example/v1',
      'http://router.requesty.ai/v1',
      'https://169.254.169.254/v1',
    ]) {
      await expect(saveAIConnection({ baseUrl, apiKey: KEY })).rejects.toMatchObject({ statusCode: 400 })
    }
    expect(calls).toHaveLength(0)
  })
})
describe('remote classification and embeddings', () => {
  beforeEach(async () => {
    stubProvider(() => ({}))
    await saveAIConnection({ baseUrl: 'https://router.requesty.ai/v1', apiKey: KEY })
    if (!(await listTags()).length) {
      await saveTag({
        name: 'Receipts',
        description: 'Purchases and receipts',
        color: 'emerald',
        bundle: true,
      })
    }
  })
  it('keeps the Ollama cloud guard for local models only', async () => {
    const settings = await aiSettings()
    expect(
      aiSettingsSchema.safeParse({ ...settings, provider: 'ollama', model: 'gpt-oss:cloud' }).success,
    ).toBe(false)
    expect(
      aiSettingsSchema.safeParse({
        ...settings,
        provider: 'openai',
        engine: 'chat',
        model: 'azure/gpt-5@westeurope',
      }).success,
    ).toBe(true)
  })
  it('sends decision models to System One and prices the reported tokens', async () => {
    const tag = (await listTags())[0]!
    calls = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: RequestInit = {}) => {
        calls.push({ url, headers: {}, body: options.body ? JSON.parse(String(options.body)) : undefined })
        if (url.endsWith('/models/decision')) {
          return new Response(
            JSON.stringify({
              data: [
                { id: 'cloudflare/clef-flash', pricing: { input: 9e-8, output: 0 }, data_retention: false },
              ],
            }),
          )
        }
        return new Response(
          JSON.stringify({
            answers: Object.fromEntries(
              (await listTags()).map(item => [
                `tag_${item.id}`,
                { type: 'noul', noul: item.id === tag.id ? 0.91 : 0.1 },
              ]),
            ),
            usage: { input_tokens: 1000, output_tokens: 0 },
          }),
        )
      }),
    )
    const settings = {
      ...(await aiSettings()),
      provider: 'openai' as const,
      engine: 'decision' as const,
      model: 'cloudflare/clef-flash',
    }
    expect(aiSettingsSchema.safeParse(settings).success).toBe(true)
    const result = await classifyMail({ sender: 'Shop', subject: 'Receipt', text: 'Paid' }, settings)
    expect(result.tags[0]).toMatchObject({ tagId: tag.id, score: 0.91 })
    const decision = calls.find(call => call.url.endsWith('/systemone'))!
    expect(decision.url).toBe('https://router.requesty.ai/v1/systemone')
    expect(decision.body.questions![`tag_${tag.id}`]!.type).toBe('noul')
    expect(decision.body.state!.body).toBe('Paid')
    expect((await aiUsageSummary()).recent[0]).toMatchObject({ inputTokens: 1000, cost: 0.00009 })
    expect((await providerModels(undefined, false, 'decision'))[0]).toMatchObject({
      kind: 'decision',
      inputPrice: 0.09,
    })
  })
  it('classifies through chat completions with a JSON schema and logs tokens and cost', async () => {
    const tag = (await listTags())[0]!
    stubProvider(() => ({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: `\`\`\`json\n${JSON.stringify({ tags: [{ tagId: tag.id, score: 0.93, reason: 'A receipt.' }] })}\n\`\`\``,
          },
        },
      ],
      usage: { prompt_tokens: 812, completion_tokens: 40, cost: 0.000097 },
    }))
    const settings = await saveAISettings({
      ...(await aiSettings()),
      provider: 'openai',
      engine: 'chat',
      model: requestyModel.id,
    })
    const result = await classifyMail({ sender: 'Shop', subject: 'Receipt', text: 'Paid 250 DKK' }, settings)
    expect(result.tags).toEqual([{ tagId: tag.id, score: 0.93, reason: 'A receipt.' }])
    const chat = calls.find(call => call.url.endsWith('/chat/completions'))!
    expect(chat.url).toBe('https://router.requesty.ai/v1/chat/completions')
    expect(chat.body.model).toBe(requestyModel.id)
    expect(chat.body.response_format!.type).toBe('json_schema')
    expect(chat.body.response_format!.json_schema.schema.$schema).toBeUndefined()
    expect(chat.body.messages![1]!.content).toContain('Paid 250 DKK')
    // No Ollama call is made for a remote model.
    expect(calls.some(call => call.url.includes('/api/'))).toBe(false)
    const usage = await aiUsageSummary()
    expect(usage.recent[0]).toMatchObject({
      purpose: 'classify',
      provider: 'router.requesty.ai',
      model: requestyModel.id,
      inputTokens: 812,
      outputTokens: 40,
      ok: 1,
    })
    expect(usage.day.cost).toBeCloseTo(0.000097)
  })
  it('logs failures without the key and reports them in plain terms', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ error: { message: `bad key ${KEY}` } }), { status: 401 }),
      ),
    )
    const settings = { ...(await aiSettings()), provider: 'openai' as const, engine: 'chat' as const }
    await expect(classifyMail({ sender: '', subject: '', text: '' }, settings, 'test')).rejects.toThrow(
      /router\.requesty\.ai returned HTTP 401/,
    )
    const [row] = (await aiUsageSummary()).recent
    expect(row).toMatchObject({ purpose: 'test', ok: 0 })
    expect(row!.error).not.toContain(KEY)
  })
  it('embeds through /embeddings in index order and keeps the Ollama index key unchanged', async () => {
    const ollamaKey = (
      await embeddingIndex(
        embeddingSettingsSchema.parse({ ...(await embeddingSettings()), provider: 'ollama' }),
      )
    ).key
    expect(ollamaKey.startsWith('ollama:')).toBe(true)
    const settings = embeddingSettingsSchema.parse({
      ...(await embeddingSettings()),
      enabled: true,
      provider: 'openai',
      model: 'openai/text-embedding-3-small',
      dimensions: 32,
    })
    expect((await embeddingIndex(settings)).key.startsWith('openai:')).toBe(true)
    stubProvider(() => ({
      data: [
        { index: 1, embedding: [0, 2, ...Array(30).fill(0)] },
        { index: 0, embedding: [3, 4, ...Array(30).fill(0)] },
      ],
      usage: { prompt_tokens: 9, cost: 0.0000002 },
    }))
    const [first, second] = await embed(['a', 'b'], 'passage', settings)
    expect(first![0]).toBeCloseTo(0.6)
    expect(second![1]).toBeCloseTo(1)
    expect(calls[0]!.body).toMatchObject({ model: 'openai/text-embedding-3-small', dimensions: 32 })
    expect((await aiUsageSummary()).recent[0]).toMatchObject({ purpose: 'embed', items: 2, inputTokens: 9 })
  })
  it('tells a timeout apart from a shutdown', async () => {
    const hang = vi.fn(
      (_url: string, options: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          options.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        ),
    )
    vi.stubGlobal('fetch', hang)
    await expect(remote('/embeddings', { input: ['x'] }, 20)).rejects.toThrow(
      /did not answer within 0\.02 seconds/,
    )
    const pending = remote('/embeddings', { input: ['x'] }, 60000)
    stopRemoteAI()
    await expect(pending).rejects.toThrow(/Postroom restarted/)
  })
  it('caches the model list per address', async () => {
    stubProvider(() => ({}))
    await providerModels()
    await providerModels()
    expect(calls.filter(call => call.url.endsWith('/models'))).toHaveLength(0)
  })
})

it.each([
  ['false', false],
  ['true', true],
] as const)(
  'passes fresh=%s to both model lists when embedding discovery falls back',
  async (fresh, expected) => {
    vi.stubGlobal('defineEventHandler', defineEventHandler)
    vi.stubGlobal('getQuery', getQuery)
    vi.stubGlobal('validateInput', validateInput)
    const chat = normalizeModel(requestyModel)
    const embedding = normalizeModel({ id: 'text-embedding-3-small' })
    const lists = vi
      .spyOn(provider, 'providerModels')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([chat, embedding])
    const { default: models } = await import('../server/api/settings/ai/models.get')
    const event = requestEvent(
      new Request(
        `https://example.test/api/settings/ai/models?provider=openai&kind=embedding&fresh=${fresh}`,
      ),
    )
    expect(await models(event)).toEqual({ models: [embedding], error: null })
    expect(lists.mock.calls).toEqual([
      [undefined, expected, 'embedding'],
      [undefined, expected],
    ])
  },
)
