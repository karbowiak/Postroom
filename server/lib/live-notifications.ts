import { postgres } from './postgres'
import { db } from './db'
import { liveChannel } from '../../shared/live'

export type LiveSignal =
  | { kind: 'event'; accountId: string; id: number }
  | { kind: 'session'; hash: string }
  | { kind: 'desktop'; accountId: string; subscriptionId: string; availableAt: number }

/** PostgreSQL releases this signal only after the queued notification commits. */
export async function publishDesktopWake(subscriptionId: string, availableAt: number) {
  await db()
    .prepare(
      `SELECT pg_notify(?,json_build_object('kind','desktop','accountId',app.current_account(),
        'subscriptionId',?::text,'availableAt',?::bigint)::text)`,
    )
    .get(liveChannel, subscriptionId, availableAt)
}

export function parseLiveSignal(payload: string): LiveSignal | null {
  try {
    const value = JSON.parse(payload) as Partial<LiveSignal> | null
    if (
      value?.kind === 'event' &&
      typeof value.accountId === 'string' &&
      /^[a-f\d-]{36}$/i.test(value.accountId) &&
      Number.isSafeInteger(value.id) &&
      value.id! > 0
    ) {
      return value as LiveSignal
    }
    if (value?.kind === 'session' && typeof value.hash === 'string' && /^[a-f\d]{64}$/.test(value.hash)) {
      return value as LiveSignal
    }
    if (
      value?.kind === 'desktop' &&
      typeof value.accountId === 'string' &&
      /^[a-f\d-]{36}$/i.test(value.accountId) &&
      typeof value.subscriptionId === 'string' &&
      /^[a-f\d]{64}$/.test(value.subscriptionId) &&
      Number.isSafeInteger(value.availableAt)
    ) {
      return value as LiveSignal
    }
  } catch {
    /* Malformed database notifications carry no authority. */
  }
  return null
}
export async function listenForLiveChanges(onSignal: (signal: LiveSignal) => void, onReconnect: () => void) {
  const subscription = await postgres().listen(
    liveChannel,
    payload => {
      const signal = parseLiveSignal(payload)
      if (signal) onSignal(signal)
    },
    onReconnect,
  )
  return () => subscription.unlisten()
}
