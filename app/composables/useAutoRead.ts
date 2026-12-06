import { watch, onMounted, onBeforeUnmount, ref, type Ref } from 'vue'
/** Only a rendered message in the active tab accrues read time. */
export function useAutoRead(
  message: Ref<{ id: number; flags: string[] } | null>,
  ready: Ref<number | null>,
  delay: Ref<number | null>,
  enabled: Ref<boolean>,
  mark: (id: number) => Promise<void>,
) {
  const suppressed = ref<number | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined
  let mounted = false
  let focused = true
  function arm() {
    clearTimeout(timer)
    const row = message.value
    if (
      !mounted ||
      !row ||
      !enabled.value ||
      ready.value !== row.id ||
      suppressed.value === row.id ||
      delay.value === null ||
      row.flags?.includes('\\Seen') ||
      document.visibilityState === 'hidden' ||
      !focused
    ) {
      return
    }
    const id = row.id
    timer = setTimeout(() => {
      timer = undefined
      if (message.value?.id === id && enabled.value && document.visibilityState !== 'hidden' && focused) {
        void mark(id).catch(() => {
          suppressed.value = id
        })
      }
    }, delay.value * 1000)
  }
  const onFocus = () => {
    focused = true
    arm()
  }
  const onBlur = () => {
    // Focusing the email iframe can blur the parent window while the whole
    // document is still active. Only leaving the browser stops read time.
    focused = document.hasFocus()
    arm()
  }
  watch(
    () => message.value?.id,
    () => {
      suppressed.value = null
    },
  )
  watch(
    [() => message.value?.id, () => message.value?.flags?.join(','), ready, delay, enabled, suppressed],
    arm,
  )
  onMounted(() => {
    mounted = true
    focused = document.hasFocus()
    document.addEventListener('visibilitychange', arm)
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    arm()
  })
  onBeforeUnmount(() => {
    mounted = false
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', arm)
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('blur', onBlur)
  })
  return {
    suppress: (id: number) => {
      suppressed.value = id
      arm()
    },
  }
}
