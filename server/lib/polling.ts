/** Timed work never overlaps itself; stopping drains an in-flight pass before shutdown. */
export function startPolling(work: () => Promise<unknown>, delay: number, onError: (error: unknown) => void) {
  let active: Promise<unknown> | undefined
  let stopped = false
  const timer = setInterval(() => {
    if (stopped || active) return
    active = Promise.resolve()
      .then(work)
      .catch(onError)
      .finally(() => {
        active = undefined
      })
  }, delay)
  timer.unref()
  return async () => {
    stopped = true
    clearInterval(timer)
    await active
  }
}
