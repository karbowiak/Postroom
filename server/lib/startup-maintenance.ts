import { listAccounts, getAccount } from './accounts'
import { withAccount } from './account-context'
import { safeError } from './db'
import { recoverSyncRuns } from './sync-runs'
import { backfillEmbeddingBatch } from './embedding-config'
export function isDatabaseContention(error: unknown) {
  return (
    !!error &&
    typeof error === 'object' &&
    ['40001', '40P01', '55P03'].includes(
      String(
        (
          error as {
            code?: string
          }
        ).code,
      ),
    )
  )
}
export async function startStartupMaintenance() {
  const pending = (await listAccounts()).map(account => ({ id: account.id, cursor: 0, recovered: false }))
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  function schedule(delay: number) {
    if (stopped || !pending.length) return
    timer = setTimeout(step, delay)
    timer.unref()
  }
  async function step() {
    if (stopped) return
    const account = pending.shift()
    if (!account) return
    let delay = 25
    try {
      if (await getAccount(account.id)) {
        await withAccount(account.id, async () => {
          if (!account.recovered) {
            await recoverSyncRuns()
            account.recovered = true
          }
          const batch = await backfillEmbeddingBatch(account.cursor)
          if (!batch.done) {
            account.cursor = batch.cursor
            pending.push(account)
            return
          }
        })
      }
    } catch (error) {
      if (isDatabaseContention(error)) {
        pending.push(account)
        delay = 1000
      } else {
        console.error('[startup maintenance]', safeError(error))
      }
    }
    schedule(delay)
  }
  schedule(1500)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
