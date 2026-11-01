import { useAccountQuery } from './useAccountQuery'
import type { AccountQueue } from '../utils/background-jobs'

/** This account's background jobs; live `queue` events refresh it. */
export function useAccountQueue() {
  const query = useAccountQuery('queue', request => request<AccountQueue>('/api/queue'), 15_000)
  // Relative times ("in 40 s") need a ticking clock between refreshes.
  const now = ref(Date.now())
  let timer: ReturnType<typeof setInterval> | undefined
  onMounted(() => {
    timer = setInterval(() => (now.value = Date.now()), 5_000)
  })
  onBeforeUnmount(() => clearInterval(timer))
  return { ...query, now }
}
