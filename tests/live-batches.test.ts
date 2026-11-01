import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLiveBatches, type LiveBatch } from '../server/lib/live-batches'
afterEach(() => vi.useRealTimers())
describe('Bounded live-event batching', () => {
  it('coalesces duplicate IDs and turns oversized bursts into account reconciliation', async () => {
    vi.useFakeTimers()
    const deliver = vi.fn(async (_id: string, _batch: LiveBatch) => {})
    const batcher = createLiveBatches(deliver, vi.fn())
    batcher.queue('alice', { id: 1 })
    batcher.queue('alice', { id: 1 })
    for (let id = 1; id <= 1001; id++) batcher.queue('bob', { id })
    await vi.advanceTimersByTimeAsync(50)
    expect(deliver).toHaveBeenCalledTimes(2)
    expect(deliver.mock.calls[0]).toMatchObject(['alice', { ids: new Set([1]), resync: false }])
    expect(deliver.mock.calls[1]).toMatchObject(['bob', { ids: new Set(), resync: true }])
    await batcher.stop()
  })
  it('bounds concurrent accounts, never overlaps one account, and drains on shutdown', async () => {
    vi.useFakeTimers()
    const releases: (() => void)[] = []
    const deliver = vi.fn(() => new Promise<void>(resolve => releases.push(resolve)))
    const batcher = createLiveBatches(deliver, vi.fn())
    for (let i = 0; i < 8; i++) batcher.queue(String(i), { id: i + 1 })
    await vi.advanceTimersByTimeAsync(50)
    expect(deliver).toHaveBeenCalledTimes(4)
    batcher.queue('0', { id: 99 })
    await vi.advanceTimersByTimeAsync(100)
    expect(deliver).toHaveBeenCalledTimes(4)
    const stopped = vi.fn()
    const stopping = batcher.stop().then(stopped)
    expect(stopped).not.toHaveBeenCalled()
    for (const release of releases) release()
    await stopping
    await vi.advanceTimersByTimeAsync(1000)
    expect(stopped).toHaveBeenCalledTimes(1)
    expect(deliver).toHaveBeenCalledTimes(4)
  })
})
