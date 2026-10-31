import { useVisibleInterval } from './useVisibleInterval'
export function useMailClock() {
  // Serialize the reference time so relative dates hydrate without a midnight race.
  const clock = useState('mail-clock', () => Date.now())
  useVisibleInterval(() => {
    clock.value = Date.now()
  }, 60_000)
  return clock
}
