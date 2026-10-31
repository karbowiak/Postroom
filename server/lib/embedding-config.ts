import { z } from 'zod'
import { db, hash, transaction } from './db'
import { modelNameSchema, ollamaUrlSchema, rejectOllamaCloud } from './ai'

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
export function embeddingSettings(): EmbeddingSettings {
  return embeddingSettingsSchema.parse(
    JSON.parse(
      (db().prepare("SELECT value FROM app_settings WHERE key='ai.embeddings'").get() as { value: string })
        .value,
    ),
  )
}
export function embeddingIndex(settings = embeddingSettings()) {
  // Vectors from different models live in different spaces, so the provider is part of the key.
  // Ollama keeps its original key so existing indexes survive this upgrade.
  const key = `${settings.provider}:${hash(JSON.stringify({ model: settings.model, dimensions: settings.dimensions, queryPrefix: settings.queryPrefix, passagePrefix: settings.passagePrefix, version: 1 }))}`
  return { key, table: `vectors_${hash(key).slice(0, 16)}`, settings }
}
export function ensureEmbeddingIndex(settings = embeddingSettings()) {
  const index = embeddingIndex(settings)
  db().exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${index.table} USING vec0(chunk_id INTEGER PRIMARY KEY, embedding float[${settings.dimensions}] distance_metric=cosine)`,
  )
  return index
}
export function backfillEmbeddings() {
  const index = ensureEmbeddingIndex()
  if (!index.settings.enabled) return { queued: 0 }
  const now = Date.now()
  return {
    queued: db()
      .prepare(
        `INSERT OR IGNORE INTO jobs(job_key,chunk_id,model,available_at,created_at)
    SELECT ? || ':' || c.id,c.id,?,?,? FROM chunks c WHERE NOT EXISTS(SELECT 1 FROM ${index.table} v WHERE v.chunk_id=c.id)`,
      )
      .run(index.key, index.key, now, now).changes,
  }
}
export function saveEmbeddingSettings(input: EmbeddingSettings, rebuild = false) {
  const settings = embeddingSettingsSchema.parse(input)
  return transaction(() => {
    const changed = embeddingIndex(settings).key !== embeddingIndex().key
    if (changed && !rebuild) {
      throw new Error(
        'Changing the embedding provider, model, dimensions or prefixes requires rebuilding the vector index.',
      )
    }
    if (rebuild) {
      db().prepare('DELETE FROM jobs').run()
      const tables = db()
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'vectors_*'")
        .all() as { name: string }[]
      for (const { name } of tables) if (/^vectors_[0-9a-f]{16}$/.test(name)) db().exec(`DROP TABLE ${name}`)
      db().prepare('UPDATE chunks SET embedded_model=NULL').run()
    }
    db()
      .prepare("UPDATE app_settings SET value=?,updated_at=? WHERE key='ai.embeddings'")
      .run(JSON.stringify(settings), Date.now())
    const result = backfillEmbeddings()
    return { settings, ...result, rebuilt: rebuild }
  })
}

/** What a rebuild would re-embed: every chunk, with a rough token count (four characters each). */
export function embeddingCorpus() {
  const row = db()
    .prepare('SELECT COUNT(*) AS chunks, COALESCE(SUM(length(text)),0) AS characters FROM chunks')
    .get() as {
    chunks: number
    characters: number
  }
  return { chunks: row.chunks, tokens: Math.round(row.characters / 4) }
}

/**
 * Recent pace for the current model: the average time per successful batch request over the
 * last 50, so Settings can estimate throughput for a batch size and request count.
 */
export function embeddingPace(settings = embeddingSettings()) {
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS samples, AVG(duration_ms) AS ms, AVG(items) AS items FROM (SELECT duration_ms, items
      FROM ai_requests WHERE purpose='embed' AND ok=1 AND model=? ORDER BY id DESC LIMIT 50)`,
    )
    .get(settings.model) as { samples: number; ms: number | null; items: number | null }
  const queued = (
    db().prepare("SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued','retry','running')").get() as {
      n: number
    }
  ).n
  return { samples: row.samples, msPerRequest: row.ms, itemsPerRequest: row.items, queued }
}
