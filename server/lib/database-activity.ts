import type { DatabaseActivity } from '../../shared/system-info'
type Counters = Omit<DatabaseActivity, 'meanTimeMs'>
const accounts = new Map<string, Counters>()
function counters(accountId: string) {
  const current = accounts.get(accountId)
  if (current) return current
  if (accounts.size >= 1000) {
    const idle = [...accounts].find(([, value]) => !value.active)
    if (!idle) return undefined
    accounts.delete(idle[0])
  }
  const value: Counters = {
    calls: 0,
    failed: 0,
    active: 0,
    peak: 0,
    totalTimeMs: 0,
    maxTimeMs: null,
    since: new Date().toISOString(),
  }
  accounts.set(accountId, value)
  return value
}
/** In-memory account counters. No query text, parameters or extra database writes. */
export async function trackDatabaseCall<T>(
  accountId: string | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const value = accountId ? counters(accountId) : undefined
  if (!value) return work()
  const start = performance.now()
  value.active++
  value.peak = Math.max(value.peak, value.active)
  try {
    return await work()
  } catch (error) {
    value.failed++
    throw error
  } finally {
    const elapsed = performance.now() - start
    value.calls++
    value.active--
    value.totalTimeMs += elapsed
    value.maxTimeMs = Math.max(value.maxTimeMs || 0, elapsed)
  }
}
export function databaseActivity(accountId: string): DatabaseActivity {
  const value = counters(accountId) || {
    calls: 0,
    failed: 0,
    active: 0,
    peak: 0,
    totalTimeMs: 0,
    maxTimeMs: null,
    since: new Date().toISOString(),
  }
  return { ...value, meanTimeMs: value.calls ? value.totalTimeMs / value.calls : null }
}
