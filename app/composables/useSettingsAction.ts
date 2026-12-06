import { ref } from 'vue'
import { requestErrorMessage } from '~/utils/request-error'

/**
 * Shared pending/error/notice lifecycle for settings mutations, with the caller's own refresh scope.
 * `work` may return the notice text to show. `onError` sends failures elsewhere (a toast) instead of `error`.
 */
export function useSettingsAction(
  refresh?: () => Promise<unknown>,
  options: { onError?: (message: string) => void } = {},
) {
  const busy = ref('')
  const error = ref('')
  const notice = ref('')
  async function act(name: string, work: () => Promise<unknown>, fallback: string) {
    if (busy.value) return
    busy.value = name
    error.value = notice.value = ''
    try {
      const done = await work()
      await refresh?.()
      if (typeof done === 'string') notice.value = done
    } catch (cause) {
      const message = requestErrorMessage(cause, fallback)
      if (options.onError) options.onError(message)
      else error.value = message
    } finally {
      busy.value = ''
    }
  }
  return { busy, error, notice, act }
}
