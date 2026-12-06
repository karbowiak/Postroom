import { db } from './db'
import { classificationEligibility } from './mail-classification-scope'
import { indexChunks } from './queue'

/** Junk gets no search chunks and no vectors. The rule is the one that keeps junk from AI tagging. */
export type JunkRule = Awaited<ReturnType<typeof classificationEligibility>>
export const junkRule = () => classificationEligibility('m')

export function chunkSource(row: { subject: string; sender: string; recipients: string; text: string }) {
  return `Subject: ${row.subject}\nFrom: ${row.sender}\nTo: ${row.recipients}\n\n${row.text}`
}

/** Indexes one new message unless it is junk. */
export async function indexUnlessJunk(id: number, text: string, rule: JunkRule) {
  const eligible = await db()
    .prepare(`SELECT 1 AS found FROM messages m WHERE m.id=? AND ${rule.sql}`)
    .get(id, ...rule.params)
  if (eligible) await indexChunks(id, text)
  return !!eligible
}

/**
 * Brings the semantic index in line with junk after mail moves or its flags change. Chunks of junk go,
 * and their vectors and queued embedding work with them. Mail that left junk is indexed again from the
 * stored text, newest first, `limit` messages for each call.
 */
export async function reconcileJunkIndex(limit = 200) {
  const rule = await junkRule()
  const removed = await db()
    .prepare(
      `DELETE FROM chunks c USING messages m
       WHERE m.account_id=c.account_id AND m.id=c.message_id AND NOT (${rule.sql})`,
    )
    .run(...rule.params)
  const restore = await db()
    .prepare(
      `SELECT m.id,m.subject,m.sender,m.recipients,m.text FROM messages m
       WHERE ${rule.sql} AND NOT EXISTS(SELECT 1 FROM chunks c WHERE c.message_id=m.id)
       ORDER BY m.date DESC,m.id DESC LIMIT ?`,
    )
    .all<{ id: number; subject: string; sender: string; recipients: string; text: string }>(
      ...rule.params,
      limit,
    )
  for (const row of restore) await indexChunks(Number(row.id), chunkSource(row))
  return { removed: Number(removed.changes), indexed: restore.length }
}
