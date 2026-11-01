import { db, transaction } from './db'
import { publishEvent } from './events'
import type { AIPurpose } from '../../shared/ai-providers'
import type { AIUsage as AIUsageSummary } from '../../shared/live'

export type AIUsage = {
  inputTokens?: number | null
  outputTokens?: number | null
  cost?: number | null
}
export type AIRequestMeta = { purpose: AIPurpose; provider: string; model: string; items?: number }
export type AIRequestResult = AIUsage & { durationMs: number; error?: string }

/** Store usage and its notification atomically; a rolled-back request never emits an update. */
export async function recordAIRequest(meta: AIRequestMeta, result: AIRequestResult) {
  await transaction(async () => {
    await db()
      .prepare(
        `INSERT INTO ai_requests(created_at,purpose,provider,model,items,input_tokens,output_tokens,cost,duration_ms,ok,error)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        Date.now(),
        meta.purpose,
        meta.provider,
        meta.model,
        meta.items ?? 1,
        result.inputTokens ?? null,
        result.outputTokens ?? null,
        result.cost ?? null,
        result.durationMs,
        result.error ? 0 : 1,
        result.error ?? null,
      )
    await publishEvent('ai-usage', { purpose: meta.purpose })
  })
}

/** Hourly account maintenance, rather than a DELETE before every inference request. */
export async function expireAIRequests(now = Date.now()) {
  return transaction(async () => {
    const result = await db()
      .prepare('DELETE FROM ai_requests WHERE created_at<?')
      .run(now - 90 * 86400000)
    if (result.changes) await publishEvent('ai-usage', { expired: true })
    return result.changes
  })
}

type Totals = AIUsageSummary['day']
const emptyTotals = (): Totals => ({ requests: 0, failed: 0, inputTokens: 0, outputTokens: 0, cost: 0 })

async function usageWindows(now: number) {
  const rows = await db()
    .prepare(
      `SELECT created_at>=? AS today, COUNT(*) AS requests,
      COALESCE(SUM(1-ok)::double precision,0) AS failed,
      COALESCE(SUM(input_tokens)::double precision,0) AS "inputTokens",
      COALESCE(SUM(output_tokens)::double precision,0) AS "outputTokens",
      COALESCE(SUM(cost)::double precision,0) AS cost
      FROM ai_requests WHERE created_at>=? GROUP BY today`,
    )
    .all<Totals & { today: boolean }>(now - 86400000, now - 30 * 86400000)
  let day = emptyTotals()
  const month = emptyTotals()
  for (const { today, ...totals } of rows) {
    if (today) day = totals
    for (const key of Object.keys(month) as (keyof Totals)[]) month[key] += totals[key]
  }
  return { day, month }
}

export async function aiUsageSummary(): Promise<AIUsageSummary> {
  const now = Date.now()
  const [windows, models, recent] = await Promise.all([
    usageWindows(now),
    db()
      .prepare(
        `SELECT provider, model, purpose, COUNT(*) AS requests, COALESCE(SUM(input_tokens)::double precision,0) AS "inputTokens",
        COALESCE(SUM(output_tokens)::double precision,0) AS "outputTokens", COALESCE(SUM(cost)::double precision,0) AS cost, MAX(created_at) AS "lastAt"
        FROM ai_requests WHERE created_at>=? GROUP BY provider, model, purpose ORDER BY "lastAt" DESC LIMIT 12`,
      )
      .all<AIUsageSummary['models'][number]>(now - 30 * 86400000),
    db()
      .prepare(
        `SELECT id, created_at AS "createdAt", purpose, provider, model, items, input_tokens AS "inputTokens",
        output_tokens AS "outputTokens", cost, duration_ms AS "durationMs", ok, error
        FROM ai_requests ORDER BY id DESC LIMIT 50`,
      )
      .all<AIUsageSummary['recent'][number]>(),
  ])
  return { ...windows, models, recent }
}
