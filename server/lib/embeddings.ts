import { ollama } from './ai'
import {
  type AIUsage,
  type EmbeddingResponse,
  openAIUsage,
  priceUsage,
  providerLabel,
  remote,
  tracked,
} from './ai-provider'
import { currentAccount } from './accounts'
import { db, safeError, withLease } from './db'
import { type EmbeddingSettings, embeddingSettings, embeddingIndex } from './embedding-config'
import { type Job, claimJobs, completeJob, failJob } from './queue'
import { publishEvent } from './events'

const states = new Map<string, { status: string; error: string | null; provider: string }>()
export function embeddingState() {
  const id = currentAccount()?.id || 'default'
  if (!states.has(id)) states.set(id, { status: 'idle', error: null, provider: 'Ollama' })
  return states.get(id)!
}
async function ollamaVectors(
  texts: string[],
  settings: EmbeddingSettings,
): Promise<{ vectors: unknown; usage: AIUsage }> {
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
    120_000,
  )
  return {
    vectors: response.embeddings as unknown,
    usage: { inputTokens: response.prompt_eval_count, cost: 0 },
  }
}
async function remoteVectors(
  texts: string[],
  settings: EmbeddingSettings,
): Promise<{ vectors: unknown; usage: AIUsage }> {
  const response = await remote<EmbeddingResponse>(
    '/embeddings',
    { model: settings.model, input: texts, dimensions: settings.dimensions },
    120_000,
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
  settings = embeddingSettings(),
): Promise<number[][]> {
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
    () => (settings.provider === 'openai' ? remoteVectors(input, settings) : ollamaVectors(input, settings)),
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
function claimBatches(settings: EmbeddingSettings) {
  const batches: Job[][] = []
  for (let i = 0; i < settings.concurrency; i++) {
    const jobs = claimJobs(settings.batchSize)
    if (!jobs.length) break
    batches.push(jobs)
  }
  return batches
}

/** Stores one batch's vectors, unless the model changed while it was being embedded. */
function storeBatch(jobs: Job[], vectors: number[][], indexKey: string) {
  if (embeddingIndex().key !== indexKey || !embeddingSettings().enabled) {
    for (const job of jobs) failJob(job, 'Embedding settings changed during inference')
    return 0
  }
  jobs.forEach((job, i) => completeJob(job, vectors[i]!))
  return jobs.length
}

function keepLeases(jobs: Job[]) {
  return setInterval(() => {
    const extend = db().prepare(
      "UPDATE jobs SET lease_until=? WHERE id=? AND lease_token=? AND state='running'",
    )
    for (const job of jobs) extend.run(Date.now() + 300_000, job.id, job.lease_token)
  }, 30_000)
}

/**
 * Drains the queue for about 55 seconds per run (the task runs every minute). Two knobs set the
 * pace: `batchSize` chunks per request and `concurrency` requests in flight at once. Local Ollama
 * works best at 1 request; hosted providers usually take several.
 */
export async function processEmbeddings() {
  const state = embeddingState()
  return withLease('embeddings', async () => {
    const started = Date.now()
    let processed = 0
    do {
      const settings = embeddingSettings()
      if (!settings.enabled) return { processed, disabled: true }
      const index = embeddingIndex(settings)
      state.provider = settings.provider === 'ollama' ? 'Ollama' : providerLabel('openai')
      const batches = claimBatches(settings)
      if (!batches.length) break
      state.status = 'working'
      const heartbeat = keepLeases(batches.flat())
      let failed = false
      try {
        const results = await Promise.allSettled(
          batches.map(jobs =>
            embed(
              jobs.map(job => job.text),
              'passage',
              settings,
            ),
          ),
        )
        results.forEach((result, i) => {
          const jobs = batches[i]!
          if (result.status === 'fulfilled') {
            processed += storeBatch(jobs, result.value, index.key)
            return
          }
          failed = true
          state.error = safeError(result.reason)
          for (const job of jobs) failJob(job, state.error)
        })
        state.status = failed ? 'error' : 'ready'
        if (!failed) state.error = null
        publishEvent('embeddings', { processed })
      } finally {
        clearInterval(heartbeat)
      }
      // Back off after any failure; failed jobs wait for their retry time.
      if (failed) break
    } while (Date.now() - started < 55_000)
    return { processed }
  })
}
