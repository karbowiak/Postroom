import { useQuery, type EntryKey, type UseQueryOptions } from '@pinia/colada'
import type { AuthSession, CalendarSummary } from '~/types/api'

export function useAccountId() {
  const { data: session } = useNuxtData<AuthSession>('auth-session')
  return session.value?.user?.accountId || ''
}

/** A cache namespace per authenticated account; SSR requests keep their session cookie. */
export function useAccountQuery<T>(
  resource: string | (() => EntryKey),
  fetcher: (request: ReturnType<typeof useRequestFetch>) => Promise<T>,
  options: Pick<UseQueryOptions<T>, 'staleTime' | 'enabled' | 'placeholderData'> = {},
) {
  const request = useRequestFetch()
  const accountId = useAccountId()
  const key = typeof resource === 'string' ? [accountId, resource] : () => [accountId, ...resource()]
  return useQuery({ key, query: () => fetcher(request), staleTime: 60_000, ...options })
}

export const useAiConnection = () =>
  useAccountQuery('ai-connection', request => request('/api/settings/ai/connection'))

export const useTagsQuery = () =>
  useAccountQuery('tags', request => request('/api/tags'), { staleTime: 1000 })

export const useStatusQuery = () =>
  useAccountQuery('status', request => request('/api/status'), { staleTime: 1000 })

export const useCalendarList = () =>
  useAccountQuery('calendar-list', async request => {
    const { calendars } = await request<{ calendars: CalendarSummary[] }>('/api/calendar/calendars')
    return calendars
  })

export const useMailPreferences = () =>
  useAccountQuery('mail-preferences', request => request('/api/settings/mail'))
