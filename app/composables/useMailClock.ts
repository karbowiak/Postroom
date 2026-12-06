import { useNow } from './useNow'

/** Share the reference time between the message list and mail queue. */
export function useMailClock() {
  return useNow(60_000, 'mail-clock')
}
