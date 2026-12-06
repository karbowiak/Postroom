import { requestErrorStatus } from '~/utils/request-error'
// Renewal uses the HttpOnly cookie; no credentials or tokens enter client state.
export function useSessionRenewal(accountId: string) {
  let nextCheck = 0
  let pending: Promise<boolean> | undefined
  let generation = 0
  let controller: AbortController | undefined
  async function check(current: number, signal: AbortSignal) {
    try {
      const result = await $fetch('/api/auth/renew', { method: 'POST', timeout: 10_000, retry: 0, signal })
      if (current !== generation) return false
      if (result.user.accountId !== accountId) {
        // Another tab signed in as a different user. Discard this page's cache.
        window.location.reload()
        return false
      }
      nextCheck = Date.now() + 15 * 60_000
      return true
    } catch (error: unknown) {
      if (current !== generation) return false
      const status = requestErrorStatus(error)
      if (status === 401) {
        const next = location.pathname + location.search + location.hash
        window.location.assign(`/login?next=${encodeURIComponent(next)}`)
      }
      // An offline browser or restarting server is not evidence of sign-out.
      return false
    }
  }
  function refresh(force = false): Promise<boolean> {
    if (pending) return pending
    if (!force && Date.now() < nextCheck) return Promise.resolve(true)
    const current = generation
    controller = new AbortController()
    pending = check(current, controller.signal).finally(() => {
      if (current === generation) {
        pending = undefined
        controller = undefined
      }
    })
    return pending
  }
  function cancel() {
    generation++
    nextCheck = 0
    controller?.abort()
    controller = undefined
    pending = undefined
  }
  return { refresh, cancel }
}
