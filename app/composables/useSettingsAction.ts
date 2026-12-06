import { ref } from 'vue'
import { requestErrorMessage } from '~/utils/request-error'

/** Shared pending/error lifecycle for settings mutations, with the caller's own refresh scope. */
export function useSettingsAction(refresh: () => Promise<unknown>) {
  const busy = ref('')
  const error = ref('')
  async function act(name: string, work: () => Promise<unknown>, fallback: string) {
    if (busy.value) return
    busy.value = name
    error.value = ''
    try {
      await work()
      await refresh()
    } catch (cause) {
      error.value = requestErrorMessage(cause, fallback)
    } finally {
      busy.value = ''
    }
  }
  return { busy, error, act }
}
