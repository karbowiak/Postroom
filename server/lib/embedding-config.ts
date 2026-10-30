import { z } from 'zod'
import { db, hash, transaction } from './db'
import { aiSettingsSchema } from './ai'

export const embeddingSettingsSchema = z.object({
  enabled: z.boolean(),
  baseUrl: aiSettingsSchema.shape.baseUrl,
  model: aiSettingsSchema.shape.model,
  dimensions: z.number().int().min(32).max(4096),
  batchSize: z.number().int().min(1).max(32),
  queryPrefix: z.string().max(500),
  passagePrefix: z.string().max(500),
})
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
  const key = `ollama:${hash(JSON.stringify({ model: settings.model, dimensions: settings.dimensions, queryPrefix: settings.queryPrefix, passagePrefix: settings.passagePrefix, version: 1 }))}`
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
        'Changing the embedding model, dimensions or prefixes requires rebuilding the vector index.',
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
