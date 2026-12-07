import { db } from '../db'

type Observation = { sender: string | null; reporter: string | null }

/**
 * Use the newest 40 Inbox UIDs so a provider change ages out old evidence, independent of the
 * sender's Date header. A candidate needs 75% of messages AND 75% of the latest votes from sender
 * domains, with at least five supporting domains. The first count includes silent and uncached
 * mail so a minority cannot win by supplying the only reports. The second keeps one sender's
 * burst (including different addresses at that domain) from supplying independent votes.
 */
export function majorityReporter(recent: Observation[]): string | null {
  const messages = new Map<string, number>()
  const domains = new Map<string, string | null>()
  for (const { sender, reporter } of recent) {
    if (reporter) messages.set(reporter, (messages.get(reporter) || 0) + 1)
    const domain = sender?.slice(sender.lastIndexOf('@') + 1).toLowerCase()
    if (domain && !domains.has(domain)) domains.set(domain, reporter)
  }
  for (const [id, count] of messages) {
    if (count < recent.length * 0.75) continue
    const supporters = [...domains.values()].filter(reporter => reporter === id).length
    if (supporters >= 5 && supporters >= domains.size * 0.75) return id
  }
  return null
}

/** Re-measure on every reader or inspector request, including hits in the HTML cache. */
export async function trustedReporter(messageId: number) {
  const recent = await db()
    .prepare(
      `WITH recent AS (
         SELECT m.id, m.uid, m.flags FROM messages m
         JOIN mailboxes inbox ON m.mailbox_id=inbox.id
         WHERE inbox.mail_account_id=(
           SELECT b.mail_account_id FROM messages target JOIN mailboxes b ON b.id=target.mailbox_id
           WHERE target.id=?
         ) AND lower(inbox.path)='inbox'
         ORDER BY m.uid DESC LIMIT 40
       )
       SELECT c.sender_address AS sender, c.sender_verdict->>'authservId' AS reporter FROM recent m
       LEFT JOIN mail_render_cache c ON c.message_id=m.id
       WHERE NOT jsonb_exists_any(lower(m.flags::text)::jsonb, ARRAY['\\draft','\\deleted','\\junk','$junk','junk'])
       AND NOT EXISTS (SELECT 1 FROM mail_accounts a
         WHERE lower(c.sender_address) IN (lower(a.email),lower(a.username)))
       ORDER BY m.uid DESC`,
    )
    .all<Observation>(messageId)
  return majorityReporter(recent)
}

/** Re-measure sender verification for the mail accounts with tracking links on a list page. */
export async function trustedReporters(mailAccountIds: number[]) {
  const mailboxes = [...new Set(mailAccountIds)]
  if (!mailboxes.length) return new Map<number, string | null>()
  const rows = await db()
    .prepare(
      `SELECT a.id AS mail_account_id,c.sender_address AS sender,c.sender_verdict->>'authservId' AS reporter
       FROM mail_accounts a
       CROSS JOIN LATERAL (
         SELECT m.id,m.uid,m.flags,m.account_id FROM messages m
         JOIN mailboxes inbox ON m.account_id=inbox.account_id AND m.mailbox_id=inbox.id
         WHERE inbox.mail_account_id=a.id AND lower(inbox.path)='inbox'
         ORDER BY m.uid DESC LIMIT 40
       ) recent
       LEFT JOIN mail_render_cache c ON c.account_id=recent.account_id AND c.message_id=recent.id
       WHERE a.id IN (${mailboxes.map(() => '?').join(',')})
         AND NOT jsonb_exists_any(lower(recent.flags::text)::jsonb, ARRAY['\\draft','\\deleted','\\junk','$junk','junk'])
         AND NOT EXISTS (SELECT 1 FROM mail_accounts own
           WHERE lower(c.sender_address) IN (lower(own.email),lower(own.username)))
       ORDER BY a.id,recent.uid DESC`,
    )
    .all<Observation & { mail_account_id: number }>(...mailboxes)
  const observations = Map.groupBy(rows, row => row.mail_account_id)
  return new Map([...observations].map(([id, recent]) => [id, majorityReporter(recent)]))
}
