import { z } from 'zod'
import { createError } from 'h3'
import { db, transaction } from './db'
import { identitySQL } from './mail-identity'
import { publishEvent } from './events'

export const tagSchema = z.object({
  name: z.string().trim().min(1).max(40),
  color: z.enum(['emerald', 'amber', 'sky', 'violet', 'rose', 'blue', 'neutral']),
  description: z.string().trim().max(500).default(''),
  bundle: z.boolean().default(true),
})
export type Tag = z.infer<typeof tagSchema> & { id: number; count: number; suggestions: number }
export const tagActionSchema = z.object({
  messageIds: z.array(z.number().int().positive()).min(1).max(100),
  tagId: z.number().int().positive(),
  action: z.enum(['apply', 'remove', 'accept', 'reject']),
})
export function mailIdentity(messageId: number) {
  const row = db()
    .prepare(`SELECT ${identitySQL()} AS identity FROM messages m WHERE id=?`)
    .get(messageId) as { identity: string } | undefined
  if (!row) throw createError({ statusCode: 404, message: 'Message not found; refresh your mail list.' })
  return row.identity
}
export function listTags() {
  return (
    db()
      .prepare(
        `SELECT t.*,coalesce(sum(a.state='accepted'),0) AS count,coalesce(sum(a.state='suggested'),0) AS suggestions
    FROM mail_tags t LEFT JOIN mail_annotations a ON a.tag_id=t.id
    AND EXISTS(SELECT 1 FROM messages m WHERE ${identitySQL()}=a.identity)
    GROUP BY t.id ORDER BY t.name`,
      )
      .all() as any[]
  ).map(row => ({ ...row, bundle: !!row.bundle })) as Tag[]
}
export function serverKeywords() {
  return db()
    .prepare(
      `SELECT f.value AS keyword,COUNT(*) AS count FROM messages m,json_each(m.flags) f
    WHERE substr(f.value,1,1)!=char(92) GROUP BY f.value ORDER BY count DESC`,
    )
    .all() as { keyword: string; count: number }[]
}
export function saveTag(input: z.infer<typeof tagSchema>, id?: number) {
  const duplicate = db()
    .prepare('SELECT id FROM mail_tags WHERE name=? COLLATE NOCASE AND id!=?')
    .get(input.name, id || 0)
  if (duplicate) throw createError({ statusCode: 409, message: 'A tag with that name already exists.' })
  if (id) {
    if (
      !db()
        .prepare('UPDATE mail_tags SET name=?,color=?,description=?,bundle=? WHERE id=?')
        .run(input.name, input.color, input.description, Number(input.bundle), id).changes
    ) {
      throw createError({ statusCode: 404, message: 'Tag not found.' })
    }
    return { id }
  }
  return {
    id: Number(
      db()
        .prepare('INSERT INTO mail_tags(name,color,description,bundle) VALUES(?,?,?,?)')
        .run(input.name, input.color, input.description, Number(input.bundle)).lastInsertRowid,
    ),
  }
}
export function annotations(identity: string) {
  return (
    db()
      .prepare(
        `SELECT t.id,t.name,t.color,t.bundle,a.source,a.state,a.model,a.score,a.reason,a.updated_at
    FROM mail_annotations a JOIN mail_tags t ON t.id=a.tag_id WHERE a.identity=? AND a.state!='rejected' ORDER BY t.name`,
      )
      .all(identity) as any[]
  ).map(row => ({ ...row, bundle: !!row.bundle }))
}
export function recordAnnotation(
  identity: string,
  tag: { id: number; name: string },
  source: 'manual' | 'ai',
  state: 'accepted' | 'suggested' | 'rejected',
  model: string | null = null,
  score: number | null = null,
  reason: string | null = null,
) {
  const now = Date.now()
  db()
    .prepare(
      `INSERT INTO mail_annotations(identity,tag_id,source,state,model,score,reason,updated_at) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(identity,tag_id) DO UPDATE SET source=excluded.source,state=excluded.state,model=excluded.model,score=excluded.score,reason=excluded.reason,updated_at=excluded.updated_at`,
    )
    .run(identity, tag.id, source, state, model, score, reason, now)
  db()
    .prepare(
      'INSERT INTO annotation_events(identity,tag_id,tag_name,source,state,model,score,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    )
    .run(identity, tag.id, tag.name, source, state, model, score, reason, now)
  publishEvent('tags', { tagId: tag.id })
}
export function changeTags(input: z.infer<typeof tagActionSchema>) {
  return transaction(() => {
    const tag = db().prepare('SELECT id,name FROM mail_tags WHERE id=?').get(input.tagId) as
      { id: number; name: string } | undefined
    if (!tag) throw createError({ statusCode: 404, message: 'Tag not found.' })
    const identities = [...new Set(input.messageIds.map(mailIdentity))]
    for (const identity of identities) {
      const current = db()
        .prepare('SELECT * FROM mail_annotations WHERE identity=? AND tag_id=?')
        .get(identity, tag.id) as any
      if (input.action === 'accept' && current?.state !== 'suggested') continue
      recordAnnotation(
        identity,
        tag,
        'manual',
        ['apply', 'accept'].includes(input.action) ? 'accepted' : 'rejected',
        current?.model || null,
        current?.score ?? null,
        current?.reason || null,
      )
    }
    return { updated: identities.length }
  })
}
export function annotationHistory(id: number) {
  return db()
    .prepare(
      'SELECT tag_name,source,state,model,score,reason,created_at FROM annotation_events WHERE identity=? ORDER BY id DESC LIMIT 50',
    )
    .all(mailIdentity(id))
}
