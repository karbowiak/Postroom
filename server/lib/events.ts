import { db } from './db'
import type { EventTopic, LiveEvent } from '../../shared/live'
export type { EventTopic } from '../../shared/live'
export async function publishEvent(topic: EventTopic, payload: Record<string, unknown> = {}) {
  const result = await db()
    .prepare('INSERT INTO live_events(topic,payload,created_at) VALUES(?,?,?)')
    .run(topic, JSON.stringify(payload), Date.now())
  return Number(result.lastInsertRowid)
}
export async function eventCursor() {
  return (
    (await db().prepare('SELECT coalesce(MAX(id),0) AS id FROM live_events').get()) as {
      id: number
    }
  ).id
}
export async function eventsSince(cursor: number) {
  return (
    (await db()
      .prepare('SELECT id,topic,payload,created_at FROM live_events WHERE id>? ORDER BY id LIMIT 100')
      .all(cursor)) as {
      id: number
      topic: EventTopic
      payload: string
      created_at: number
    }[]
  ).map(row => ({ ...row, payload: JSON.parse(row.payload) }))
}
/** Exact IDs also deliver transactions that committed after a higher sequence ID. */
export async function eventsByIds(ids: number[]): Promise<LiveEvent[]> {
  if (!ids.length) return []
  const rows = await db()
    .prepare(
      `SELECT id,topic,payload,created_at FROM live_events WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
    )
    .all<Omit<LiveEvent, 'payload'> & { payload: string }>(...ids)
  return rows.map(row => ({ ...row, payload: JSON.parse(row.payload) }))
}
