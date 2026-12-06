import { useAccountQuery } from './useAccountQuery'
import { useNow } from './useNow'
import type { AccountQueue } from '../utils/background-jobs'

/** This account's background jobs; live `queue` events refresh it. */
export function useAccountQueue() {
  const query = useAccountQuery('queue', request => request<AccountQueue>('/api/queue'), {
    staleTime: 15_000,
  })
  // Relative times ("in 40 s") need a ticking clock between refreshes.
  return { ...query, now: useNow(5_000, 'queue-clock') }
}
