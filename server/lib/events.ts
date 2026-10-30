import { db } from './db'
export type EventTopic =
  'mail' | 'sync' | 'embeddings' | 'classification' | 'tags' | 'settings' | 'connection'
export function publishEvent(topic: EventTopic, payload: Record<string, unknown> = {}) {
  const result = db()
    .prepare('INSERT INTO live_events(topic,payload,created_at) VALUES(?,?,?)')
    .run(topic, JSON.stringify(payload), Date.now())
  return Number(result.lastInsertRowid)
}
export function eventCursor() {
  return (db().prepare('SELECT coalesce(MAX(id),0) AS id FROM live_events').get() as { id: number }).id
}
export function eventsSince(cursor: number) {
  return (
    db()
      .prepare('SELECT id,topic,payload,created_at FROM live_events WHERE id>? ORDER BY id LIMIT 100')
      .all(cursor) as { id: number; topic: EventTopic; payload: string; created_at: number }[]
  ).map(row => ({ ...row, payload: JSON.parse(row.payload) }))
}
