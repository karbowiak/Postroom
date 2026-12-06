import type { Ref } from 'vue'
import { useVisibleInterval } from './useVisibleInterval'

/**
 * A ticking "now" for relative times. The server value is serialized, so the client hydrates the same
 * text; the clock pauses while the page is hidden. Callers that tick at different rates use their own key.
 */
export function useNow(intervalMs = 60_000, key = 'now'): Ref<number> {
  const now = useState(key, () => Date.now())
  useVisibleInterval(() => {
    now.value = Date.now()
  }, intervalMs)
  return now
}
