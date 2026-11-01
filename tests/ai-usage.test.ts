import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { db } from '../server/lib/db'
import { registerAccount } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { aiUsageSummary, expireAIRequests, recordAIRequest } from '../server/lib/ai-usage'
import { tracked } from '../server/lib/ai-provider'
import { eventCursor, eventsSince } from '../server/lib/events'

const day = 86400000
const meta = { purpose: 'test' as const, provider: 'ollama' as const, model: 'fixture' }

async function seed(at: number, ok = 1, tokens: number | null = 10, cost: number | null = 0.25) {
  await db()
    .prepare(
      `INSERT INTO ai_requests(created_at,purpose,provider,model,input_tokens,output_tokens,cost,duration_ms,ok)
      VALUES(?,'test','fixture','fixture',?,?,?,1,?)`,
    )
    .run(at, tokens, tokens, cost, ok)
}

beforeEach(async () => {
  await db().exec('DELETE FROM ai_requests')
})
afterEach(() => vi.restoreAllMocks())

describe('Account AI usage', () => {
  it('calculates both windows in one aggregate without counting older history or null usage', async () => {
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    await seed(now - day, 0)
    await seed(now - 30 * day)
    await seed(now - 30 * day - 1, 1, 100, 99)
    await seed(now, 1, null, null)
    const prepare = vi.spyOn(db(), 'prepare')
    const summary = await aiUsageSummary()
    expect(summary.day).toEqual({ requests: 2, failed: 1, inputTokens: 10, outputTokens: 10, cost: 0.25 })
    expect(summary.month).toEqual({ requests: 3, failed: 1, inputTokens: 20, outputTokens: 20, cost: 0.5 })
    expect(summary.models).toHaveLength(1)
    expect(summary.models[0]).toMatchObject({ requests: 3, inputTokens: 20, cost: 0.5 })
    expect(summary.recent).toHaveLength(4)
    expect(prepare).toHaveBeenCalledTimes(3)
  })

  it('returns zero totals for an account without requests', async () => {
    const summary = await aiUsageSummary()
    expect(summary.day).toEqual({ requests: 0, failed: 0, inputTokens: 0, outputTokens: 0, cost: 0 })
    expect(summary.month).toEqual(summary.day)
    expect(summary.recent).toEqual([])
    expect(summary.models).toEqual([])
  })

  it('rolls back usage when its notification cannot be stored', async () => {
    const cursor = await eventCursor()
    const prepare = db().prepare.bind(db())
    const failure = new Error('notification write fixture')
    const spy = vi.spyOn(db(), 'prepare').mockImplementation(sql => {
      if (sql.includes('INSERT INTO live_events')) throw failure
      return prepare(sql)
    })
    await expect(recordAIRequest(meta, { durationMs: 1 })).rejects.toBe(failure)
    spy.mockRestore()
    expect((await aiUsageSummary()).recent).toEqual([])
    expect(await eventsSince(cursor)).toEqual([])
  })

  it('expires history during maintenance, scoped to the account, rather than on every request', async () => {
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const other = await registerAccount({
      host: 'mail.example.test',
      port: 993,
      user: `${randomUUID()}@example.test`,
      password: '',
    })
    await withAccount(other.id, () => seed(now - 91 * day))
    await seed(now - 90 * day - 1)
    await seed(now - 90 * day)
    await recordAIRequest(meta, { durationMs: 1 })
    expect((await aiUsageSummary()).recent).toHaveLength(3)
    const cursor = await eventCursor()
    expect(await expireAIRequests(now)).toBe(1)
    expect(await expireAIRequests(now)).toBe(0)
    expect((await aiUsageSummary()).recent).toHaveLength(2)
    expect((await eventsSince(cursor)).map(event => event.payload)).toEqual([{ expired: true }])
    expect(await withAccount(other.id, async () => (await aiUsageSummary()).recent)).toHaveLength(1)
  })
})

describe('Inference and telemetry failure isolation', () => {
  function failLogging() {
    const prepare = db().prepare.bind(db())
    vi.spyOn(db(), 'prepare').mockImplementation(sql => {
      if (sql.includes('INSERT INTO ai_requests')) throw new Error('usage write fixture')
      return prepare(sql)
    })
    return vi.spyOn(console, 'error').mockImplementation(() => {})
  }

  it('keeps a successful result when persisting telemetry fails, without repeating inference', async () => {
    const log = failLogging()
    const value = { content: 'valid response' }
    const run = vi.fn().mockResolvedValue(value)
    await expect(tracked(meta, run, () => ({ inputTokens: 10 }))).resolves.toBe(value)
    expect(run).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith('[AI usage]', 'usage write fixture')
  })

  it('preserves the original provider error if telemetry also fails', async () => {
    const log = failLogging()
    const failure = new Error('provider failure fixture')
    const run = vi.fn().mockRejectedValue(failure)
    await expect(tracked(meta, run, () => ({}))).rejects.toBe(failure)
    expect(run).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledOnce()
  })

  it('does not discard a valid response if usage extraction fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const value = { content: 'valid response' }
    await expect(
      tracked(
        meta,
        async () => value,
        () => {
          throw new Error('usage parse fixture')
        },
      ),
    ).resolves.toBe(value)
    expect(log).toHaveBeenCalledWith('[AI usage]', 'usage parse fixture')
    expect((await aiUsageSummary()).recent).toEqual([])
  })
})
