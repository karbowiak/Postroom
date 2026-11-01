import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { MailCollection } from '../../shared/mail-folders'
import type { LiveSubscription } from '../../shared/live'
export const initialMailContext = () => ({
  folder: 'INBOX',
  collection: undefined as MailCollection | undefined,
  search: '',
  mode: 'keyword' as 'keyword' | 'semantic' | 'hybrid',
  mailTab: 'all',
  tagFilter: undefined as number | undefined,
  keywordFilter: '',
  offset: 0,
})
export interface MailViewSnapshot {
  path: string
  listPath: string
  context: ReturnType<typeof initialMailContext>
}
export const useWorkspaceStore = defineStore('workspace', () => {
  const accountId = ref('')
  const socketState = ref<'connecting' | 'live' | 'reconnecting' | 'offline'>('connecting')
  const lastEventAt = ref<number | null>(null)
  const watchedFolder = ref('INBOX')
  const lastMailPath = ref('/mail/inbox')
  const mailContext = ref(initialMailContext())
  const bundleReturn = ref<MailViewSnapshot | null>(null)
  const subscriptions = ref<Record<LiveSubscription, number>>({ system: 0, 'ai-usage': 0 })
  function reset() {
    accountId.value = ''
    socketState.value = 'offline'
    lastEventAt.value = null
    watchedFolder.value = 'INBOX'
    lastMailPath.value = '/mail/inbox'
    mailContext.value = initialMailContext()
    bundleReturn.value = null
    subscriptions.value = { system: 0, 'ai-usage': 0 }
  }
  return {
    accountId,
    socketState,
    lastEventAt,
    watchedFolder,
    lastMailPath,
    mailContext,
    bundleReturn,
    subscriptions,
    reset,
  }
})
