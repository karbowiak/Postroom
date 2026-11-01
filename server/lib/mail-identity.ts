import { createError } from 'h3'
import { db } from './db'

// The stored identity keeps matching and joins indexable under row-level security.
export const identitySQL = (alias = 'm') => (alias ? alias + '.identity' : 'identity')

/** Resolve a selection in one query, preserving input order and rejecting missing messages. */
export async function mailIdentities(ids: number[]): Promise<string[]> {
  if (!ids.length) return []
  const unique = [...new Set(ids)]
  const rows = await db()
    .prepare(`SELECT id,identity FROM messages WHERE id IN (${unique.map(() => '?').join(',')})`)
    .all<{ id: number; identity: string }>(...unique)
  const identities = new Map(rows.map(row => [row.id, row.identity]))
  return ids.map(id => {
    const identity = identities.get(id)
    if (identity === undefined) {
      throw createError({ statusCode: 404, message: 'Message not found; refresh your mail list.' })
    }
    return identity
  })
}

export async function mailIdentity(id: number): Promise<string> {
  return (await mailIdentities([id]))[0]!
}
