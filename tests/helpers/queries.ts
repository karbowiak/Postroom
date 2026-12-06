import { vi } from 'vitest'
import { ref } from 'vue'
import { createPinia } from 'pinia'
import { PiniaColada, useQueryCache } from '@pinia/colada'

/** Real account-scoped Colada cache with a synthetic Nuxt request context. */
export function accountQueries(
  values: Record<string, unknown> = {},
  request = vi.fn(async (_url: string) => ({})),
  accountId = 'fixture',
) {
  const pinia = createPinia()
  const cache = useQueryCache(pinia)
  for (const [key, value] of Object.entries(values)) cache.setQueryData([accountId, key], value)
  vi.stubGlobal('useNuxtData', () => ({ data: ref({ user: { accountId } }) }))
  vi.stubGlobal('useRequestFetch', () => request)
  return { pinia, cache, request, plugins: [pinia, PiniaColada] }
}
