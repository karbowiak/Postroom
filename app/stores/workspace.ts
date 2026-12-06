import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { MailCollection } from '../../shared/mail-folders'
import type { LiveSubscription } from '../../shared/live'
export const initialMailContext = () => ({
  folder: 'INBOX',
  /** One account's folder or special mailbox; undefined is the unified one. */
  mailAccountId: undefined as number | undefined,
  collection: undefined as MailCollection | undefined,
  search: '',
  mode: 'keyword' as 'keyword' | 'semantic' | 'hybrid',
  mailTab: 'all',
  tagFilter: undefined as number | undefined,
  keywordFilter: '',
  offset: 0,
  /** The card inbox pages by server cursor: the ones before the current page, and its own. */
  cardCursors: [] as string[],
})
export interface MailViewSnapshot {
  path: string
  listPath: string
  context: ReturnType<typeof initialMailContext>
}
export const useWorkspaceStore = defineStore('workspace', () => {
  const accountId = ref('')
  const socketState = ref<'connecting' | 'live' | 'reconnecting' | 'offline'>('connecting')
  const watchedFolder = ref('INBOX')
  const watchedMailAccount = ref<number | undefined>()
  const lastMailPath = ref('/mail/inbox')
  const mailContext = ref(initialMailContext())
  const bundleReturn = ref<MailViewSnapshot | null>(null)
  const subscriptions = ref<Record<LiveSubscription, number>>({ system: 0, 'ai-usage': 0 })
  function reset() {
    accountId.value = ''
    socketState.value = 'offline'
    watchedFolder.value = 'INBOX'
    watchedMailAccount.value = undefined
    lastMailPath.value = '/mail/inbox'
    mailContext.value = initialMailContext()
    bundleReturn.value = null
    subscriptions.value = { system: 0, 'ai-usage': 0 }
  }
  return {
    accountId,
    socketState,
    watchedFolder,
    watchedMailAccount,
    lastMailPath,
    mailContext,
    bundleReturn,
    subscriptions,
    reset,
  }
})
