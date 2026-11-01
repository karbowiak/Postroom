export type LiveBatch = {
  ids: Set<number>
  resync: boolean
  status: boolean
  system: boolean
  usage: boolean
}
/** Coalesce bursts per account, with bounded IDs/concurrency and no timer while idle. */
export function createLiveBatches(
  deliver: (accountId: string, batch: LiveBatch) => Promise<void>,
  onError: (accountId: string, error: unknown) => void,
) {
  const pending = new Map<string, LiveBatch>()
  const active = new Map<string, Promise<void>>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  function pump() {
    timer = undefined
    for (const [accountId, batch] of pending) {
      if (active.size >= 4) break
      if (active.has(accountId)) continue
      pending.delete(accountId)
      const work = Promise.resolve()
        .then(() => deliver(accountId, batch))
        .catch(error => onError(accountId, error))
        .finally(() => {
          active.delete(accountId)
          if (!stopped && pending.size) schedule()
        })
      active.set(accountId, work)
    }
  }
  function schedule() {
    if (!timer && !stopped) {
      timer = setTimeout(pump, 50)
      timer.unref()
    }
  }
  return {
    queue(
      accountId: string,
      update: { id?: number; resync?: boolean; status?: boolean; system?: boolean; usage?: boolean } = {},
    ) {
      if (stopped) return
      const batch = pending.get(accountId) ?? {
        ids: new Set<number>(),
        resync: false,
        status: false,
        system: false,
        usage: false,
      }
      batch.resync ||= !!update.resync
      batch.system ||= !!update.system
      batch.status ||= !!update.status
      batch.usage ||= !!update.usage
      if (update.id && !batch.resync) batch.ids.add(update.id)
      if (batch.ids.size > 1000) batch.resync = true
      if (batch.resync) batch.ids.clear()
      pending.set(accountId, batch)
      schedule()
    },
    async stop() {
      stopped = true
      clearTimeout(timer)
      pending.clear()
      await Promise.allSettled(active.values())
    },
  }
}
