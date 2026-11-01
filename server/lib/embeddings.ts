import { ollama } from './ai'
import {
  type EmbeddingResponse,
  openAIUsage,
  priceUsage,
  providerLabel,
  remote,
  tracked,
} from './ai-provider'
import type { AIUsage } from './ai-usage'
import { currentAccount } from './accounts'
import { db, safeError, withLease } from './db'
import { type EmbeddingSettings, embeddingSettings, embeddingIndex } from './embedding-config'
import { type Job, claimJobs, completeJobs, failJob } from './queue'
import { publishEvent } from './events'
import { startPolling } from './polling'
const states = new Map<
  string,
  {
    status: string
    error: string | null
    provider: string
  }
>()
export async function embeddingState(accountId?: string) {
  const id = accountId ?? (await currentAccount())?.id ?? 'default'
  if (!states.has(id)) states.set(id, { status: 'idle', error: null, provider: 'Ollama' })
  return states.get(id)!
}
async function ollamaVectors(
  texts: string[],
  settings: EmbeddingSettings,
): Promise<{
  vectors: unknown
  usage: AIUsage
}> {
  const info = await ollama('/api/show', settings, { model: settings.model }, 5000)
  if (info.remote_host || info.remote_model) throw new Error('Select a locally installed embedding model.')
  if (!info.capabilities?.includes('embedding')) {
    throw new Error('The selected model does not support embeddings.')
  }
  const response = await ollama(
    '/api/embed',
    settings,
    {
      model: settings.model,
      input: texts,
      dimensions: settings.dimensions,
      truncate: false,
      keep_alive: '5m',
    },
    120000,
  )
  return {
    vectors: response.embeddings as unknown,
    usage: { inputTokens: response.prompt_eval_count, cost: 0 },
  }
}
async function remoteVectors(
  texts: string[],
  settings: EmbeddingSettings,
): Promise<{
  vectors: unknown
  usage: AIUsage
}> {
  const response = await remote<EmbeddingResponse>(
    '/embeddings',
    { model: settings.model, input: texts, dimensions: settings.dimensions },
    120000,
  )
  const rows = Array.isArray(response.data) ? [...response.data] : []
  rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  return {
    vectors: rows.map(row => row.embedding) as unknown,
    usage: await priceUsage(settings.model, openAIUsage(response), 'embedding'),
  }
}
export async function embed(
  texts: string[],
  purpose: 'query' | 'passage',
  settings?: EmbeddingSettings,
): Promise<number[][]> {
  settings ??= await embeddingSettings()
  if (!settings.enabled) throw new Error('Embeddings are paused in Settings.')
  const prefix = purpose === 'query' ? settings.queryPrefix : settings.passagePrefix
  const input = texts.map(text => prefix + text)
  const { vectors } = await tracked(
    {
      purpose: purpose === 'query' ? 'search' : 'embed',
      provider: settings.provider,
      model: settings.model,
      items: texts.length,
    },
    async () =>
      settings.provider === 'openai'
        ? await remoteVectors(input, settings)
        : await ollamaVectors(input, settings),
    result => result.usage,
  )
  if (
    !Array.isArray(vectors) ||
    vectors.length !== texts.length ||
    vectors.some(
      vector =>
        !Array.isArray(vector) ||
        vector.length !== settings.dimensions ||
        vector.some(value => typeof value !== 'number' || !Number.isFinite(value)),
    )
  ) {
    throw new Error('Embedding response has invalid dimensions or values. Check the model settings.')
  }
  return (vectors as number[][]).map(vector => {
    const length = Math.hypot(...vector)
    if (!length) throw new Error('Embedding model returned a zero vector.')
    return vector.map(value => value / length)
  })
}
/** Claims up to `concurrency` batches at once; each batch becomes one request to the model. */
async function claimBatches(settings: EmbeddingSettings) {
  const batches: Job[][] = []
  for (let i = 0; i < settings.concurrency; i++) {
    const jobs = await claimJobs(settings.batchSize)
    if (!jobs.length) break
    batches.push(jobs)
  }
  return batches
}
/** Stores one batch's vectors, unless the model changed while it was being embedded. */
async function storeBatch(jobs: Job[], vectors: number[][], indexKey: string) {
  if ((await embeddingIndex()).key !== indexKey || !(await embeddingSettings()).enabled) {
    for (const job of jobs) await failJob(job, 'Embedding settings changed during inference')
    return 0
  }
  return await completeJobs(jobs, vectors)
}
function keepLeases(jobs: Job[]) {
  const owned = JSON.stringify(jobs.map(job => ({ id: job.id, token: job.lease_token })))
  return startPolling(
    () =>
      db()
        .prepare(
          `UPDATE jobs j SET lease_until=?
         FROM jsonb_to_recordset(?::text::jsonb) AS owned(id bigint,token text)
         WHERE j.id=owned.id AND j.lease_token=owned.token AND j.state='running'`,
        )
        .run(Date.now() + 300000, owned),
    30000,
    error => console.error('[embedding lease]', safeError(error)),
  )
}
async function settleBatch(result: PromiseSettledResult<number[][]>, jobs: Job[], key: string) {
  if (result.status === 'fulfilled') {
    return { processed: await storeBatch(jobs, result.value, key), error: null }
  }
  const error = safeError(result.reason)
  for (const job of jobs) await failJob(job, error)
  return { processed: 0, error }
}
/**
 * Drains the queue for about 55 seconds per run (the task runs every minute). Two knobs set the
 * pace: `batchSize` chunks per request and `concurrency` requests in flight at once. Local Ollama
 * works best at 1 request; hosted providers usually take several.
 */
export async function processEmbeddings() {
  const state = await embeddingState()
  return await withLease('embeddings', async () => {
    const started = Date.now()
    let processed = 0
    do {
      const settings = await embeddingSettings()
      if (!settings.enabled) return { processed, disabled: true }
      const index = await embeddingIndex(settings)
      state.provider = settings.provider === 'ollama' ? 'Ollama' : await providerLabel('openai')
      const batches = await claimBatches(settings)
      if (!batches.length) break
      state.status = 'working'
      await publishEvent('embeddings', { state: 'working' })
      const stopHeartbeat = keepLeases(batches.flat())
      let failed: boolean
      try {
        const results = await Promise.allSettled(
          batches.map(
            async jobs =>
              await embed(
                jobs.map(job => job.text),
                'passage',
                settings,
              ),
          ),
        )
        const outcomes = await Promise.all(
          results.map((result, i) => settleBatch(result, batches[i]!, index.key)),
        )
        processed += outcomes.reduce((count, outcome) => count + outcome.processed, 0)
        state.error = outcomes.find(outcome => outcome.error)?.error || null
        failed = !!state.error
        state.status = failed ? 'error' : 'ready'
        await publishEvent('embeddings', { processed })
      } finally {
        await stopHeartbeat()
      }
      // Back off after any failure; failed jobs wait for their retry time.
      if (failed) break
    } while (Date.now() - started < 55000)
    return { processed }
  })
}
