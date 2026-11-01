import { useQuery } from '@pinia/colada'

/** A cache namespace per authenticated account; SSR requests keep their session cookie. */
export function useAccountQuery<T>(
  resource: string,
  fetcher: (request: ReturnType<typeof useRequestFetch>) => Promise<T>,
  staleTime = 60000,
) {
  const request = useRequestFetch()
  const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
  const accountId = session.value?.user?.accountId || ''
  return useQuery({ key: [accountId, resource], query: () => fetcher(request), staleTime })
}
