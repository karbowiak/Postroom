import { afterEach, describe, expect, it, vi } from 'vitest'
import { startPolling } from '../server/lib/polling'

afterEach(() => vi.useRealTimers())

describe('Background polling', () => {
  it('skips overlapping ticks, drains on stop and never reschedules after stopping', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const work = vi.fn(
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        }),
    )
    const error = vi.fn()
    const stop = startPolling(work, 100, error)
    await vi.advanceTimersByTimeAsync(500)
    expect(work).toHaveBeenCalledTimes(1)
    const drained = vi.fn()
    const stopping = stop().then(drained)
    await Promise.resolve()
    expect(drained).not.toHaveBeenCalled()
    finish()
    await stopping
    await vi.advanceTimersByTimeAsync(1000)
    expect(work).toHaveBeenCalledTimes(1)
    expect(error).not.toHaveBeenCalled()
  })

  it('reports a failed pass and continues on the next tick', async () => {
    vi.useFakeTimers()
    const failure = new Error('transient fixture')
    const work = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined)
    const onError = vi.fn()
    const stop = startPolling(work, 100, onError)
    await vi.advanceTimersByTimeAsync(200)
    expect(onError).toHaveBeenCalledWith(failure)
    expect(work).toHaveBeenCalledTimes(2)
    await stop()
  })
})
