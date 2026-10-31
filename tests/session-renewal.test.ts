// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSessionRenewal } from '../app/composables/useSessionRenewal'

const request = vi.fn()
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.UTC(2026, 9, 31))
  request.mockReset().mockResolvedValue({ user: { accountId: 'alice' } })
  vi.stubGlobal('$fetch', request)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Browser session renewal', () => {
  it('coalesces concurrent checks, throttles activity and checks again after sleep', async () => {
    const authentication = useSessionRenewal('alice')
    expect(await Promise.all([authentication.refresh(), authentication.refresh()])).toEqual([true, true])
    expect(request).toHaveBeenCalledTimes(1)
    await authentication.refresh()
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(14 * 3600_000)
    expect(await authentication.refresh()).toBe(true)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenLastCalledWith('/api/auth/renew', { method: 'POST', timeout: 10_000, retry: 0 })
  })
  it('revalidates a closed socket immediately even during the normal throttle', async () => {
    const authentication = useSessionRenewal('alice')
    await authentication.refresh()
    await authentication.refresh(true)
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('retries transient network failures without sending the user to login', async () => {
    const redirect = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
    const authentication = useSessionRenewal('alice')
    request.mockRejectedValueOnce({ statusCode: 503 })
    expect(await authentication.refresh()).toBe(false)
    expect(redirect).not.toHaveBeenCalled()
    expect(await authentication.refresh()).toBe(true)
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('redirects to login only when the server confirms the session is invalid', async () => {
    const redirect = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
    request.mockRejectedValueOnce({ statusCode: 401 })
    expect(await useSessionRenewal('alice').refresh()).toBe(false)
    expect(redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/login\?next=/))
  })
  it('discards account-specific UI when another tab signed in as someone else', async () => {
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
    request.mockResolvedValueOnce({ user: { accountId: 'bob' } })
    expect(await useSessionRenewal('alice').refresh()).toBe(false)
    expect(reload).toHaveBeenCalledOnce()
  })
})
