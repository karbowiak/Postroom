/** Maximum wait for AI tagging before an Inbox arrival can appear in lists and notifications. */
export const MAIL_ARRIVAL_HOLD_MS = 30_000
export const MAIL_ARRIVAL_GRACE_MS = 1500
export const arrivalHoldCutoff = (now = Date.now()) => now - MAIL_ARRIVAL_HOLD_MS

// Classification follows the message identity, including when another indexed copy supplies its text.
export const arrivalHeld = `a.created_at>? AND EXISTS (
  SELECT 1 FROM work_items c WHERE c.account_id=m.account_id AND c.kind='classify'
    AND c.subject=m.identity AND c.state IN ('queued','running','retry')
)`

export const heldArrivals = `SELECT a.id AS arrival_id,m.id AS message_id,m.mailbox_id,m.is_read
  FROM mail_arrivals a JOIN messages m ON m.account_id=a.account_id AND m.id=a.message_id
  JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
  WHERE a.account_id=(SELECT app.current_account()) AND lower(b.path)='inbox' AND ${arrivalHeld}`

// Materialize this small set once per list query, even when it reads several pages or counts.
export const heldArrivalsCte = `held_arrivals AS MATERIALIZED (${heldArrivals})`
export const visibleMail = 'm.id NOT IN (SELECT message_id FROM held_arrivals)'

export const heldMailboxCounts = `LEFT JOIN (
  SELECT mailbox_id,count(*) AS total,count(*) FILTER (WHERE NOT is_read) AS unread
  FROM held_arrivals GROUP BY mailbox_id
) held ON held.mailbox_id=b.id`
export const visibleMailboxTotal = 'b.indexed_count-coalesce(held.total,0)'
export const visibleMailboxUnread = 'b.unread_count-coalesce(held.unread,0)'
