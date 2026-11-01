import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isDatabaseContention, startStartupMaintenance } from '../server/lib/startup-maintenance'
const mock = vi.hoisted(() => ({ accounts: [{ id: 'one' }], backfill: vi.fn(), recover: vi.fn() }))
vi.mock('../server/lib/accounts', () => ({
  listAccounts: async () => mock.accounts,
  getAccount: async (id: string) => mock.accounts.find(account => account.id === id),
}))
vi.mock('../server/lib/account-context', () => ({
  withAccount: (_id: string, work: () => unknown) => work(),
}))
vi.mock('../server/lib/embedding-config', () => ({ backfillEmbeddingBatch: mock.backfill }))
vi.mock('../server/lib/db', () => ({
  safeError: (error: Error) => error.message,
  db: () => ({ prepare: () => ({ run: mock.recover }) }),
}))
let stop: (() => void) | undefined
beforeEach(() => {
  vi.useFakeTimers()
  mock.accounts = [{ id: 'one' }]
  mock.backfill.mockReset().mockResolvedValue({ queued: 0, cursor: 0, done: true })
  mock.recover.mockReset().mockResolvedValue({ changes: 0 })
})
afterEach(() => {
  stop?.()
  stop = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
})
describe('PostgreSQL startup maintenance', () => {
  it('recovers abandoned runs before backfill, then yields between bounded slices', async () => {
    mock.backfill.mockResolvedValueOnce({ queued: 500, cursor: 700, done: false })
    stop = await startStartupMaintenance()
    expect(mock.backfill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mock.backfill).toHaveBeenNthCalledWith(1, 0)
    expect(mock.recover).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(25)
    expect(mock.backfill).toHaveBeenNthCalledWith(2, 700)
    expect(mock.recover).toHaveBeenCalledOnce()
  })
  it('retries PostgreSQL contention without advancing the cursor', async () => {
    mock.backfill.mockRejectedValueOnce(Object.assign(new Error('serialization conflict'), { code: '40001' }))
    stop = await startStartupMaintenance()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mock.recover).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1000)
    expect(mock.backfill.mock.calls).toEqual([[0], [0]])
    expect(mock.recover).toHaveBeenCalledOnce()
  })
  it('cancels batches and retries when Nitro closes', async () => {
    mock.backfill.mockResolvedValue({ queued: 500, cursor: 500, done: false })
    stop = await startStartupMaintenance()
    await vi.advanceTimersByTimeAsync(1500)
    stop()
    await vi.advanceTimersByTimeAsync(60000)
    expect(mock.backfill).toHaveBeenCalledOnce()
  })
  it('retries recovery contention before starting optional backfill', async () => {
    mock.recover.mockRejectedValueOnce(Object.assign(new Error('locked fixture'), { code: '55P03' }))
    stop = await startStartupMaintenance()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mock.backfill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(mock.recover).toHaveBeenCalledTimes(2)
    expect(mock.backfill).toHaveBeenCalledOnce()
  })
  it('ignores retired accounts and stops retrying permanent errors', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mock.accounts = [{ id: 'one' }, { id: 'retired' }]
    stop = await startStartupMaintenance()
    mock.accounts = [{ id: 'one' }]
    mock.backfill.mockRejectedValueOnce(new Error('corrupt fixture'))
    await vi.advanceTimersByTimeAsync(60000)
    expect(mock.backfill).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith('[startup maintenance]', 'corrupt fixture')
  })
  it('retries only serialization, deadlock and lock contention', () => {
    for (const code of ['40001', '40P01', '55P03']) expect(isDatabaseContention({ code })).toBe(true)
    expect(isDatabaseContention({ code: '23503' })).toBe(false)
    expect(isDatabaseContention(null)).toBe(false)
  })
})
