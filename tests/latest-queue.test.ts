import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLatestQueue } from '../app/utils/latest-queue'
/** A send function whose requests stay open until the test settles them. */
function controlledSend() {
  const calls: {
    value: string
    resolve: (result: string) => void
    reject: (error: Error) => void
  }[] = []
  const send = vi.fn(
    (value: string) =>
      new Promise<string>((resolve, reject) => {
        calls.push({ value, resolve, reject })
      }),
  )
  return { send, calls }
}
describe('Latest-wins save queue', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())
  it('coalesces rapid pushes into one save of the newest value', async () => {
    const { send, calls } = controlledSend()
    const onSaved = vi.fn()
    const queue = createLatestQueue(send, { delay: 300, onSaved, onError: vi.fn() })
    queue.push('a')
    queue.push('b')
    queue.push('c')
    await vi.advanceTimersByTimeAsync(300)
    expect(send).toHaveBeenCalledTimes(1)
    expect(calls[0]!.value).toBe('c')
    calls[0]!.resolve('saved c')
    await vi.runAllTimersAsync()
    expect(onSaved).toHaveBeenCalledWith('c', 'saved c')
    expect(queue.busy).toBe(false)
  })
  it('runs one request at a time and then sends only the newest value', async () => {
    const { send, calls } = controlledSend()
    const onSaved = vi.fn()
    const queue = createLatestQueue(send, { delay: 300, onSaved, onError: vi.fn() })
    queue.push('a')
    await vi.advanceTimersByTimeAsync(300)
    queue.push('b')
    queue.push('c')
    await vi.advanceTimersByTimeAsync(300)
    expect(send).toHaveBeenCalledTimes(1)
    // The older save finishing must not report success while newer edits wait.
    calls[0]!.resolve('saved a')
    await vi.runAllTimersAsync()
    expect(onSaved).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(2)
    expect(calls[1]!.value).toBe('c')
    calls[1]!.resolve('saved c')
    await vi.runAllTimersAsync()
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(onSaved).toHaveBeenCalledWith('c', 'saved c')
  })
  it('waits for the quiet period when edits continue during a request', async () => {
    const { send, calls } = controlledSend()
    const queue = createLatestQueue(send, { delay: 300, onSaved: vi.fn(), onError: vi.fn() })
    queue.push('a')
    await vi.advanceTimersByTimeAsync(300)
    queue.push('b')
    calls[0]!.resolve('saved a')
    await vi.advanceTimersByTimeAsync(100)
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(send).toHaveBeenCalledTimes(2)
    expect(calls[1]!.value).toBe('b')
  })
  it('reports a failure only when no newer value supersedes it', async () => {
    const { send, calls } = controlledSend()
    const onError = vi.fn()
    const onSaved = vi.fn()
    const queue = createLatestQueue(send, { delay: 300, onSaved, onError })
    queue.push('a')
    await vi.advanceTimersByTimeAsync(300)
    queue.push('b')
    calls[0]!.reject(new Error('offline'))
    await vi.runAllTimersAsync()
    expect(onError).not.toHaveBeenCalled()
    calls[1]!.reject(new Error('offline'))
    await vi.runAllTimersAsync()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onSaved).not.toHaveBeenCalled()
    expect(queue.busy).toBe(false)
  })
})
