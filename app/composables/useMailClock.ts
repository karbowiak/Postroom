export function useMailClock() {
  // Serialize the reference time so relative dates hydrate without a midnight race.
  const clock = useState('mail-clock', () => Date.now())
  let timer: ReturnType<typeof setInterval> | undefined
  onMounted(() => {
    clock.value = Date.now()
    timer = setInterval(() => {
      clock.value = Date.now()
    }, 60_000)
  })
  onBeforeUnmount(() => clearInterval(timer))
  return clock
}
