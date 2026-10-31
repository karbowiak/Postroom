import { onMounted, onBeforeUnmount } from 'vue'

/** Pause display-only polling while hidden; run one fresh pass when returning. */
export function useVisibleInterval(callback: () => unknown, delay: number, immediate = true) {
  let timer: ReturnType<typeof setInterval> | undefined
  let visible = false
  function update(initial = false) {
    const next = document.visibilityState === 'visible'
    if (visible === next && !initial) return
    visible = next
    clearInterval(timer)
    if (!next) return
    if (!initial || immediate) void callback()
    timer = setInterval(() => void callback(), delay)
  }
  const resume = () => update()
  onMounted(() => {
    update(true)
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('pageshow', resume)
  })
  onBeforeUnmount(() => {
    clearInterval(timer)
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('pageshow', resume)
  })
}
