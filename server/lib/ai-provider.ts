import { z } from 'zod'
import { createError } from 'h3'
import {
  type AICredentials,
  credentials,
  currentAccount,
  instanceConnections,
  saveCredentials,
} from './accounts'
import { db, safeError } from './db'
import { publishEvent } from './events'
import {
  type AIPurpose,
  type ProviderModel,
  aiPresets,
  embeddingModelFacts,
  knownContext,
  modelBenchmark,
} from '../../shared/ai-providers'

/** Remote endpoints this instance may call. POSTROOM_AI_ORIGINS replaces the presets. */
export function approvedAIOrigins() {
  const listed = process.env.POSTROOM_AI_ORIGINS
    ? process.env.POSTROOM_AI_ORIGINS.split(',').map(origin => new URL(origin.trim()).origin)
    : aiPresets.map(preset => new URL(preset.baseUrl).origin)
  // Ollama serves the same API under /v1, so approved Ollama hosts work here too.
  return [...new Set([...listed, ...instanceConnections().ollamaOrigins])]
}

export const aiConnectionSchema = z.object({
  baseUrl: z
    .string()
    .trim()
    .url()
    .refine(value => {
      const url = new URL(value)
      return !url.username && !url.password && !url.search && !url.hash
    }, 'Use a plain API address without credentials or query parameters.'),
  apiKey: z.string().trim().max(1024).optional(),
})

export function aiConnection(): AICredentials | null {
  try {
    return credentials().ai || null
  } catch {
    return null
  }
}

export function aiConnectionSettings() {
  const saved = aiConnection()
  return {
    baseUrl: saved?.baseUrl || aiPresets[0].baseUrl,
    configured: !!saved,
    hasKey: !!saved?.apiKey,
    keyHint: saved?.apiKey ? `…${saved.apiKey.slice(-4)}` : '',
    host: saved ? new URL(saved.baseUrl).host : '',
    origins: approvedAIOrigins(),
  }
}

function resolveConnection(input: z.infer<typeof aiConnectionSchema>): AICredentials {
  const url = new URL(input.baseUrl)
  const baseUrl = url.href.replace(/\/$/, '')
  const local = instanceConnections().ollamaOrigins.includes(url.origin)
  if (!approvedAIOrigins().includes(url.origin) || (url.protocol !== 'https:' && !local)) {
    throw createError({
      statusCode: 400,
      message: `This AI provider is not approved for this Postroom instance. Approved: ${approvedAIOrigins().join(', ')}`,
    })
  }
  const prior = aiConnection()
  // A blank key keeps the saved one, but only for the same host: a key never follows a new address.
  const apiKey = input.apiKey || (prior && new URL(prior.baseUrl).origin === url.origin ? prior.apiKey : '')
  if (!apiKey && !local) {
    throw createError({ statusCode: 400, message: 'Enter an API key for this provider.' })
  }
  return { baseUrl, apiKey }
}

/** Checks the address and key by listing models, then stores them encrypted with the account. */
export async function saveAIConnection(input: z.infer<typeof aiConnectionSchema>) {
  const connection = resolveConnection(input)
  const models = await providerModels(connection, true)
  const account = currentAccount()!
  saveCredentials(account.id, { ...credentials(), ai: connection })
  publishEvent('settings', { section: 'ai' })
  return { ...aiConnectionSettings(), models: models.length }
}

export function clearAIConnection() {
  const account = currentAccount()!
  saveCredentials(account.id, { ...credentials(), ai: null })
  modelCache.clear()
  publishEvent('settings', { section: 'ai' })
  return aiConnectionSettings()
}

const controllers = new Set<AbortController>()
export function stopRemoteAI() {
  for (const controller of controllers) controller.abort()
  controllers.clear()
}

function errorDetail(body: unknown) {
  const error = (body as { error?: unknown })?.error
  const message = typeof error === 'string' ? error : (error as { message?: unknown })?.message
  return typeof message === 'string' ? message.slice(0, 300) : ''
}

type Usage = { prompt_tokens?: number; completion_tokens?: number; cost?: number }
export type ChatResponse = {
  choices?: { finish_reason?: string; message?: { content?: string | null } }[]
  usage?: Usage
}
export type EmbeddingResponse = { data?: { index?: number; embedding?: unknown }[]; usage?: Usage }
/** The parts of a model listing Postroom reads. Requesty, OpenRouter and OpenAI each fill some. */
type RawModel = {
  id: string
  api?: string
  description?: string
  context_window?: number
  context_length?: number
  input_price?: number
  output_price?: number
  pricing?: {
    prompt?: string | number
    completion?: string | number
    input?: number
    output?: number
    input_text?: number
  }
  supported_parameters?: string[]
  supports_output_json_schema?: boolean
  data_retention?: boolean
  data_retention_days?: number
  data_used_for_training?: boolean
  geolocation?: string
  privacy_comments?: string
}

/** One call to the saved OpenAI-compatible endpoint. Redirects are refused so the key stays put. */
export async function remote<T = unknown>(
  path: string,
  body?: unknown,
  timeout = 90_000,
  connection = aiConnection(),
): Promise<T> {
  if (!connection) throw new Error('Connect an AI provider in Settings → AI provider first.')
  const host = new URL(connection.baseUrl).host
  const controller = new AbortController()
  // Aborts come from this timer or from stopRemoteAI() when the server shuts down or reloads.
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeout)
  controllers.add(controller)
  try {
    const response = await fetch(connection.baseUrl + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: {
        ...(connection.apiKey ? { Authorization: `Bearer ${connection.apiKey}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: controller.signal,
      redirect: 'error',
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const hint = response.status === 401 ? 'Check the API key.' : 'Check the selected model.'
      throw new Error(`${host} returned HTTP ${response.status}: ${errorDetail(data) || hint}`)
    }
    return data as T
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        timedOut
          ? `${host} did not answer within ${timeout / 1000} seconds. Try again or pick a faster model.`
          : 'Stopped because Postroom restarted. The job is retried automatically.',
        { cause: error },
      )
    }
    if (error instanceof TypeError) throw new Error(`Cannot reach ${host}.`, { cause: error })
    throw error
  } finally {
    clearTimeout(timer)
    controllers.delete(controller)
  }
}

const num = (value: unknown) => (value === null || value === undefined || value === '' ? null : Number(value))
const perMillion = (value: unknown) => {
  const price = num(value)
  return price === null || !Number.isFinite(price) || price < 0 ? null : Math.round(price * 1e12) / 1e6
}
const flag = (value: unknown) => (typeof value === 'boolean' ? value : null)

/** Requesty, OpenRouter and plain OpenAI describe models differently; this reads all three. */
export function normalizeModel(raw: RawModel): ProviderModel {
  const id = String(raw.id)
  const embedding = raw.api === 'embedding' || (raw.api !== 'decision' && /embed/i.test(id))
  const params: string[] = Array.isArray(raw.supported_parameters) ? raw.supported_parameters : []
  const kind = raw.api === 'decision' ? 'decision' : embedding ? 'embedding' : 'chat'
  const privacy = typeof raw.privacy_comments === 'string' ? raw.privacy_comments.trim() : ''
  return {
    id,
    kind,
    description: String(raw.description || '').slice(0, 400),
    context: num(raw.context_window ?? raw.context_length) ?? knownContext(kind, id),
    inputPrice: perMillion(
      raw.input_price ?? raw.pricing?.prompt ?? raw.pricing?.input ?? raw.pricing?.input_text,
    ),
    outputPrice: perMillion(raw.output_price ?? raw.pricing?.completion ?? raw.pricing?.output),
    structured:
      flag(raw.supports_output_json_schema) ?? (params.length ? params.includes('structured_outputs') : null),
    retains: flag(raw.data_retention),
    retentionDays: num(raw.data_retention_days),
    training: flag(raw.data_used_for_training),
    region: typeof raw.geolocation === 'string' && raw.geolocation ? raw.geolocation : null,
    privacy:
      privacy && privacy !== 'N/A' && !/^\d{4}-\d{2}-\d{2}/.test(privacy) ? privacy.slice(0, 300) : null,
    score: modelBenchmark(kind, id)?.score ?? null,
    benchmark: modelBenchmark(kind, id)?.benchmark ?? null,
    ...(kind === 'embedding' ? { dimensions: embeddingModelFacts(id)?.dimensions ?? null } : {}),
  }
}

/** Requesty lists decision and embedding models apart from chat models. */
type ModelList = 'models' | 'decision' | 'embedding'
const modelCache = new Map<string, { at: number; models: ProviderModel[] }>()
/**
 * The provider's models. Decision models (System One: Clef, Jev, …) are listed separately by
 * Requesty under /models/decision; providers without that list simply have none.
 */
export async function providerModels(connection = aiConnection(), fresh = false, list: ModelList = 'models') {
  if (!connection) return []
  const key = `${connection.baseUrl} ${list}`
  const cached = modelCache.get(key)
  if (!fresh && cached && Date.now() - cached.at < 10 * 60_000) return cached.models
  const path = list === 'models' ? '/models' : `/models/${list}`
  let data: RawModel[] | { data?: RawModel[] }
  try {
    data = await remote<RawModel[] | { data?: RawModel[] }>(path, undefined, 15_000, connection)
  } catch (error) {
    if (list !== 'models' && error instanceof Error && /HTTP 40[45]/.test(error.message)) return []
    throw error
  }
  const rows = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : []
  const models = rows
    .filter(raw => raw && typeof raw.id === 'string')
    .map(raw => (list === 'models' ? raw : { ...raw, api: list }))
    .map(normalizeModel)
    .sort((a, b) => a.id.localeCompare(b.id))
  modelCache.set(key, { at: Date.now(), models })
  return models
}

/** Cost from the listed price when the provider reports tokens but no cost (System One does this). */
export async function priceUsage(model: string, usage: AIUsage, list: ModelList = 'models') {
  if (usage.cost != null || usage.inputTokens == null) return usage
  const info = (await providerModels(undefined, false, list).catch(() => [])).find(item => item.id === model)
  if (info?.inputPrice == null) return usage
  const cost =
    (usage.inputTokens * info.inputPrice + (usage.outputTokens ?? 0) * (info.outputPrice ?? 0)) / 1e6
  return { ...usage, cost }
}

export type AIUsage = { inputTokens?: number | null; outputTokens?: number | null; cost?: number | null }
type RequestMeta = { purpose: AIPurpose; provider: 'ollama' | 'openai'; model: string; items?: number }

export function providerLabel(provider: 'ollama' | 'openai') {
  if (provider === 'ollama') return 'ollama'
  const connection = aiConnection()
  return connection ? new URL(connection.baseUrl).host : 'openai'
}

export function recordAIRequest(meta: RequestMeta, result: AIUsage & { durationMs: number; error?: string }) {
  const now = Date.now()
  db()
    .prepare('DELETE FROM ai_requests WHERE created_at<?')
    .run(now - 90 * 86_400_000)
  db()
    .prepare(
      `INSERT INTO ai_requests(created_at,purpose,provider,model,items,input_tokens,output_tokens,cost,duration_ms,ok,error)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      now,
      meta.purpose,
      providerLabel(meta.provider),
      meta.model,
      meta.items ?? 1,
      result.inputTokens ?? null,
      result.outputTokens ?? null,
      result.cost ?? null,
      result.durationMs,
      result.error ? 0 : 1,
      result.error ?? null,
    )
}

/** Runs one model call and logs it, with its token counts and cost when the provider reports them. */
export async function tracked<T>(
  meta: RequestMeta,
  run: () => Promise<T>,
  usage: (value: T) => AIUsage | Promise<AIUsage>,
) {
  const started = Date.now()
  try {
    const value = await run()
    recordAIRequest(meta, { ...(await usage(value)), durationMs: Date.now() - started })
    return value
  } catch (error) {
    recordAIRequest(meta, { durationMs: Date.now() - started, error: safeError(error) })
    throw error
  }
}

/** OpenAI-style `usage`, including the `cost` field Requesty and OpenRouter add. */
export function openAIUsage(response: { usage?: Usage }): AIUsage {
  const usage = response?.usage || {}
  return {
    inputTokens: num(usage.prompt_tokens),
    outputTokens: num(usage.completion_tokens),
    cost: num(usage.cost),
  }
}

export function aiUsageSummary() {
  const now = Date.now()
  const window = (since: number) =>
    db()
      .prepare(
        `SELECT COUNT(*) AS requests, COALESCE(SUM(1-ok),0) AS failed, COALESCE(SUM(input_tokens),0) AS inputTokens,
      COALESCE(SUM(output_tokens),0) AS outputTokens, COALESCE(SUM(cost),0) AS cost FROM ai_requests WHERE created_at>=?`,
      )
      .get(since) as {
      requests: number
      failed: number
      inputTokens: number
      outputTokens: number
      cost: number
    }
  return {
    day: window(now - 86_400_000),
    month: window(now - 30 * 86_400_000),
    models: db()
      .prepare(
        `SELECT provider, model, purpose, COUNT(*) AS requests, COALESCE(SUM(input_tokens),0) AS inputTokens,
      COALESCE(SUM(output_tokens),0) AS outputTokens, COALESCE(SUM(cost),0) AS cost, MAX(created_at) AS lastAt
      FROM ai_requests WHERE created_at>=? GROUP BY provider, model, purpose ORDER BY lastAt DESC LIMIT 12`,
      )
      .all(now - 30 * 86_400_000),
    recent: db()
      .prepare(
        `SELECT id, created_at AS createdAt, purpose, provider, model, items, input_tokens AS inputTokens,
      output_tokens AS outputTokens, cost, duration_ms AS durationMs, ok, error
      FROM ai_requests ORDER BY id DESC LIMIT 50`,
      )
      .all(),
  }
}
