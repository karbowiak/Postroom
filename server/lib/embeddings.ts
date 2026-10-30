import { ollama } from './ai'
import { currentAccount } from './accounts'
import { db, safeError, withLease } from './db'
import { embeddingSettings, embeddingIndex } from './embedding-config'
import { claimJobs, completeJob, failJob } from './queue'
import { publishEvent } from './events'

const states = new Map<string, { status: string; error: string | null; provider: string }>()
export function embeddingState() {
  const id = currentAccount()?.id || 'default'
  if (!states.has(id)) states.set(id, { status: 'idle', error: null, provider: 'Ollama' })
  return states.get(id)!
}
export async function embed(
  texts: string[],
  purpose: 'query' | 'passage',
  settings = embeddingSettings(),
): Promise<number[][]> {
  if (!settings.enabled) throw new Error('Embeddings are paused in Settings.')
  const info = await ollama('/api/show', settings, { model: settings.model }, 5000)
  if (info.remote_host || info.remote_model) throw new Error('Select a locally installed embedding model.')
  if (!info.capabilities?.includes('embedding')) {
    throw new Error('The selected model does not support embeddings.')
  }
  const prefix = purpose === 'query' ? settings.queryPrefix : settings.passagePrefix
  const response = await ollama(
    '/api/embed',
    settings,
    {
      model: settings.model,
      input: texts.map(text => prefix + text),
      dimensions: settings.dimensions,
      truncate: false,
      keep_alive: '5m',
    },
    120_000,
  )
  const vectors = response.embeddings as unknown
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
export async function processEmbeddings() {
  const state = embeddingState()
  return withLease('embeddings', async () => {
    const started = Date.now()
    let processed = 0
    do {
      const settings = embeddingSettings()
      if (!settings.enabled) return { processed, disabled: true }
      const index = embeddingIndex(settings)
      const jobs = claimJobs(settings.batchSize)
      if (!jobs.length) break
      state.status = 'working'
      const heartbeat = setInterval(() => {
        for (const job of jobs) {
          db()
            .prepare("UPDATE jobs SET lease_until=? WHERE id=? AND lease_token=? AND state='running'")
            .run(Date.now() + 300_000, job.id, job.lease_token)
        }
      }, 30_000)
      try {
        const vectors = await embed(
          jobs.map(job => job.text),
          'passage',
          settings,
        )
        if (embeddingIndex().key === index.key && embeddingSettings().enabled) {
          jobs.forEach((job, i) => completeJob(job, vectors[i]!))
          processed += jobs.length
        } else {
          for (const job of jobs) failJob(job, 'Embedding settings changed during inference')
        }
        state.status = 'ready'
        state.error = null
        publishEvent('embeddings', { processed: jobs.length })
      } catch (error) {
        state.error = safeError(error)
        state.status = 'error'
        for (const job of jobs) failJob(job, state.error)
        break
      } finally {
        clearInterval(heartbeat)
      }
    } while (Date.now() - started < 45_000)
    return { processed }
  })
}
