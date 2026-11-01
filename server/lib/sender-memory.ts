import { db } from './db'
import { identitySQL } from './mail-identity'
/** The address part of a From header, lower-cased: `LinkedIn <Jobs@LinkedIn.com>` is `jobs@linkedin.com`. */
export function senderAddress(sender: string) {
  const bracketed = sender.match(/<([^<>\s]+@[^<>\s]+)>/)
  const bare = sender.match(/[^\s<>"',;]+@[^\s<>"',;]+/)
  return (bracketed?.[1] || bare?.[0] || '').toLowerCase()
}
const escapeLike = (value: string) => value.replace(/[\\%_]/g, char => `\\${char}`)
type Decision = {
  tag_id: number
  name: string
  yes: number
  no: number
}
/**
 * Your own past decisions for one sender address, per tag. Only manual decisions count (applying,
 * accepting, removing or dismissing a tag); tags the model or this memory applied never feed back in,
 * so a wrong guess cannot teach itself.
 */
async function decisions(address: string) {
  return (await db()
    .prepare(
      `SELECT a.tag_id, t.name, COUNT(*) FILTER (WHERE a.state='accepted') AS yes, COUNT(*) FILTER (WHERE a.state='rejected') AS no
    FROM mail_annotations a JOIN mail_tags t ON t.id=a.tag_id
    WHERE a.source='manual' AND a.state IN ('accepted','rejected') AND a.identity IN (
      SELECT ${identitySQL()} FROM messages m WHERE lower(m.sender) ILIKE ? ESCAPE '\\')
    GROUP BY a.tag_id,t.name`,
    )
    .all(`%${escapeLike(address)}%`)) as Decision[]
}
/**
 * What to do with a new message from this sender. A tag is applied when you chose it at least `min`
 * times and nine times in ten; it is blocked when you turned it down at least `min` times and more
 * often than you kept it.
 */
export async function senderMemory(sender: string, min: number) {
  const address = senderAddress(sender)
  if (!address) return { address, apply: [], block: new Set<number>() }
  const rows = await decisions(address)
  const apply = rows
    .filter(row => row.yes >= min && row.yes >= 0.9 * (row.yes + row.no))
    .map(row => ({ tagId: row.tag_id, name: row.name, count: row.yes }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
  const block = new Set(rows.filter(row => row.no >= min && row.no > row.yes).map(row => row.tag_id))
  return { address, apply, block }
}
/** Senders the memory currently acts on, strongest first, for Settings. */
export async function learnedSenders(min: number, limit = 50) {
  const rows = (await db()
    .prepare(
      `SELECT m.sender, a.tag_id, t.name, t.color, a.state, COUNT(DISTINCT a.identity) AS n
    FROM mail_annotations a JOIN mail_tags t ON t.id=a.tag_id
    JOIN messages m ON ${identitySQL()}=a.identity
    WHERE a.source='manual' AND a.state IN ('accepted','rejected')
    GROUP BY m.sender,a.tag_id,t.name,t.color,a.state`,
    )
    .all()) as {
    sender: string
    tag_id: number
    name: string
    color: string
    state: string
    n: number
  }[]
  // Display names vary between messages, so fold by address before applying the rules.
  const byKey = new Map<
    string,
    {
      address: string
      tag: string
      color: string
      yes: number
      no: number
    }
  >()
  for (const row of rows) {
    const address = senderAddress(row.sender)
    if (!address) continue
    const key = `${address}\n${row.tag_id}`
    const entry = byKey.get(key) || { address, tag: row.name, color: row.color, yes: 0, no: 0 }
    if (row.state === 'accepted') entry.yes += row.n
    else entry.no += row.n
    byKey.set(key, entry)
  }
  return [...byKey.values()]
    .map(entry => ({
      ...entry,
      rule:
        entry.yes >= min && entry.yes >= 0.9 * (entry.yes + entry.no)
          ? ('apply' as const)
          : entry.no >= min && entry.no > entry.yes
            ? ('block' as const)
            : null,
    }))
    .filter(entry => entry.rule)
    .sort((a, b) => b.yes + b.no - (a.yes + a.no))
    .slice(0, limit)
}
