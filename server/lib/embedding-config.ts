import { z } from 'zod'
import { db, hash, transaction } from './db'
import { databaseAccountId, inDatabaseTransaction } from './postgres'
import { modelNameSchema, ollamaUrlSchema, rejectOllamaCloud } from './ollama'
import { readSetting, writeSetting } from './settings'
import { publishEvent } from './events'
export const embeddingSettingsSchema = z
  .object({
    enabled: z.boolean(),
    provider: z.enum(['ollama', 'openai']).default('ollama'),
    baseUrl: ollamaUrlSchema,
    model: modelNameSchema,
    dimensions: z.number().int().min(32).max(4096),
    /** Chunks per request. */
    batchSize: z.number().int().min(1).max(128),
    /** Requests in flight at once. */
    concurrency: z.number().int().min(1).max(16).default(1),
    queryPrefix: z.string().max(500),
    passagePrefix: z.string().max(500),
  })
  .superRefine(rejectOllamaCloud)
export type EmbeddingSettings = z.infer<typeof embeddingSettingsSchema>
const registered = new Set<string>()
export async function embeddingSettings(): Promise<EmbeddingSettings> {
  const raw = await readSetting('ai.embeddings')
  if (raw === null) throw new Error('Embedding settings are missing')
  return embeddingSettingsSchema.parse(JSON.parse(raw))
}
export async function embeddingIndex(settings?: EmbeddingSettings) {
  settings ??= await embeddingSettings()
  const key = `${settings.provider}:${hash(JSON.stringify({ model: settings.model, dimensions: settings.dimensions, queryPrefix: settings.queryPrefix, passagePrefix: settings.passagePrefix, version: 1 }))}`
  return { key, table: 'embeddings', settings }
}
export async function ensureEmbeddingIndex(settings?: EmbeddingSettings) {
  const index = await embeddingIndex(settings)
  const cacheKey = databaseAccountId() + ':' + index.key
  if (registered.has(cacheKey)) return index
  await db()
    .prepare(
      'INSERT INTO embedding_indexes(key,provider,model,dimensions,query_prefix,passage_prefix,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(account_id,key) DO NOTHING',
    )
    .run(
      index.key,
      index.settings.provider,
      index.settings.model,
      index.settings.dimensions,
      index.settings.queryPrefix,
      index.settings.passagePrefix,
      Date.now(),
    )
  if (!inDatabaseTransaction()) registered.add(cacheKey)
  return index
}
export async function backfillEmbeddings() {
  return { queued: (await backfillEmbeddingBatch(0, 2147483647)).queued }
}
export async function backfillEmbeddingBatch(afterId = 0, limit = 500) {
  const index = await ensureEmbeddingIndex()
  if (!index.settings.enabled) return { queued: 0, cursor: afterId, done: true }
  const batchLimit = limit < 0 ? 2147483647 : limit
  const result = await db()
    .prepare(
      `WITH missing AS MATERIALIZED (
      SELECT c.id FROM chunks c WHERE c.id>?
      AND NOT EXISTS(SELECT 1 FROM work_items w WHERE w.kind='embed' AND w.scope=? AND w.ref=c.id)
      AND NOT EXISTS(SELECT 1 FROM embeddings e WHERE e.chunk_id=c.id AND e.index_key=?)
      ORDER BY c.id LIMIT ?
    ), inserted AS (INSERT INTO work_items(kind,item_key,scope,ref,available_at,created_at,updated_at)
    SELECT 'embed',? || ':' || id,?,id,?,?,? FROM missing
    ON CONFLICT(account_id,kind,item_key) DO NOTHING RETURNING ref)
    SELECT (SELECT count(*) FROM inserted) AS queued,
      coalesce((SELECT max(id) FROM missing),?::bigint) AS cursor,
      (SELECT count(*) FROM missing) < ?::bigint AS done`,
    )
    .one<{ queued: number; cursor: number; done: boolean }>(
      afterId,
      index.key,
      index.key,
      batchLimit,
      index.key,
      index.key,
      Date.now(),
      Date.now(),
      Date.now(),
      afterId,
      batchLimit,
    )
  return { ...result, done: result.done || limit < 0 }
}
export async function saveEmbeddingSettings(input: EmbeddingSettings, rebuild = false) {
  const settings = embeddingSettingsSchema.parse(input)
  return await transaction(async () => {
    await db().prepare("SELECT 1 FROM app_settings WHERE key='ai.embeddings' FOR UPDATE").get()
    const previous = await embeddingSettings()
    const changed = (await embeddingIndex(settings)).key !== (await embeddingIndex(previous)).key
    if (changed && !rebuild) {
      throw new Error(
        'Changing the embedding provider, model, dimensions or prefixes requires rebuilding the vector index.',
      )
    }
    if (rebuild) {
      registered.clear()
      await db().prepare("DELETE FROM work_items WHERE kind='embed'").run()
      await db().prepare('DELETE FROM embedding_indexes').run()
      await db().prepare('UPDATE chunks SET embedded_model=NULL').run()
    }
    await writeSetting('ai.embeddings', settings)
    const resumed = settings.enabled && !previous.enabled
    const { queued } = settings.enabled && (resumed || rebuild) ? await backfillEmbeddings() : { queued: 0 }
    await publishEvent('settings', { section: 'embeddings' })
    return { settings, queued, rebuilt: rebuild, resumed }
  })
}
export async function embeddingCorpus() {
  const row = (await db()
    .prepare(
      'SELECT COUNT(*) AS chunks, COALESCE(SUM(length(text))::double precision,0) AS characters FROM chunks',
    )
    .get()) as {
    chunks: number
    characters: number
  }
  return { chunks: row.chunks, tokens: Math.round(row.characters / 4) }
}
/**
 * Recent pace for the current model: the average time per successful batch request over the
 * last 50, so Settings can estimate throughput for a batch size and request count.
 */
export async function embeddingPace(settings?: EmbeddingSettings) {
  settings ??= await embeddingSettings()
  const row = (await db()
    .prepare(
      `SELECT COUNT(*) AS samples, AVG(duration_ms)::double precision AS ms, AVG(items)::double precision AS items FROM (SELECT duration_ms, items
      FROM ai_requests WHERE purpose='embed' AND ok=1 AND model=? ORDER BY id DESC LIMIT 50)`,
    )
    .get(settings.model)) as {
    samples: number
    ms: number | null
    items: number | null
  }
  const queued = (
    (await db()
      .prepare(
        "SELECT COUNT(*) AS n FROM work_items WHERE kind='embed' AND state IN ('queued','retry','running')",
      )
      .get()) as {
      n: number
    }
  ).n
  return { samples: row.samples, msPerRequest: row.ms, itemsPerRequest: row.items, queued }
}
