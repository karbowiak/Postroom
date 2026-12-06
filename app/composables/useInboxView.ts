import { computed, ref } from 'vue'
import { useQueryCache } from '@pinia/colada'
import { useAccountId, useAccountQuery } from './useAccountQuery'
import type { InboxViewPreference } from '~/types/api'
import { requestErrorMessage } from '~/utils/request-error'

export type InboxView = InboxViewPreference['view']

export const useInboxViewQuery = () =>
  useAccountQuery('mail-inbox-view', request => request<InboxViewPreference>('/api/settings/mail/view'), {
    staleTime: 1000,
  })

/** Cards or Classic for the Inbox. The server picks the default from the AI tagging setting. */
export function useInboxView() {
  const query = useInboxViewQuery()
  const cache = useQueryCache()
  const key = [useAccountId(), 'mail-inbox-view']
  const toast = useToast()
  const view = computed<InboxView>(() => query.data.value?.view ?? 'classic')
  const saving = ref(false)

  async function choose(choice: InboxView) {
    const before = query.data.value
    if (before?.view === choice && before.choice === choice) return
    cache.setQueryData(key, { choice, view: choice })
    saving.value = true
    try {
      cache.setQueryData(
        key,
        await $fetch<InboxViewPreference>('/api/settings/mail/view', { method: 'PUT', body: { choice } }),
      )
    } catch (error) {
      if (before) cache.setQueryData(key, before)
      toast.add({ title: requestErrorMessage(error, 'Could not save the Inbox view.'), color: 'error' })
    } finally {
      saving.value = false
    }
  }

  return { query, view, saving, choose, refresh: () => query.refetch() }
}
