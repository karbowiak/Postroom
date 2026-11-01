import { onMounted, onBeforeUnmount } from 'vue'
import { useWorkspaceStore } from '../stores/workspace'
import type { LiveSubscription } from '../../shared/live'

/** Expensive snapshots are produced only while a mounted panel needs them. */
export function useLiveSubscription(topic: LiveSubscription) {
  const store = useWorkspaceStore()
  let subscribed = false
  onMounted(() => {
    subscribed = true
    store.subscriptions[topic]++
  })
  onBeforeUnmount(() => {
    if (subscribed) store.subscriptions[topic] = Math.max(0, store.subscriptions[topic] - 1)
  })
}
