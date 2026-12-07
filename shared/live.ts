import type { status } from '../server/lib/status'
import type { SystemInfo } from './system-info'

export const liveChannel = 'postroom_live'
export const eventTopics = [
  'mail',
  'sync',
  'embeddings',
  'classification',
  'tags',
  'settings',
  'connection',
  'ai-usage',
  'queue',
] as const
export type EventTopic = (typeof eventTopics)[number]
export const liveSubscriptions = ['system', 'ai-usage'] as const
export type LiveSubscription = (typeof liveSubscriptions)[number]
export type WorkspaceStatus = Awaited<ReturnType<typeof status>>
type UsageTotals = {
  requests: number
  failed: number
  inputTokens: number
  outputTokens: number
  cost: number
}
export type AIUsage = {
  day: UsageTotals
  month: UsageTotals
  models: (Omit<UsageTotals, 'failed'> & {
    provider: string
    model: string
    purpose: string
    lastAt: number
  })[]
  recent: {
    id: number
    createdAt: number
    purpose: string
    provider: string
    model: string
    items: number
    inputTokens: number | null
    outputTokens: number | null
    cost: number | null
    durationMs: number
    ok: number
    error: string | null
  }[]
}
export type LiveEvent = {
  id: number
  topic: EventTopic
  payload: Record<string, unknown>
  created_at: number
}
export type LiveSnapshots = { status?: WorkspaceStatus; system?: SystemInfo; usage?: AIUsage }
export type LiveMessage =
  | ({ type: 'events'; accountId: string; events: LiveEvent[]; cursor: number } & LiveSnapshots)
  | ({ type: 'resync'; accountId: string } & LiveSnapshots)
  | { type: 'desktop-notifications'; subscriptionId: string }
  | { type: 'ready'; cursor: number }
  | { type: 'heartbeat'; cursor: number }
  | { type: 'pong' }
  | { type: 'watch-unavailable'; folder: string }
