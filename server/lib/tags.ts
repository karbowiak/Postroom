import { mailTagKeyword } from '../../shared/mail-keywords'
import { z } from 'zod'
import { createError } from 'h3'
import { db, transaction } from './db'
import { identitySQL, mailIdentity, mailIdentities } from './mail-identity'
import { publishEvent } from './events'
import { arrivalHoldCutoff, heldArrivalsCte, visibleMail } from './mail-arrival-readiness'
import { ensureTagKeyword, queueKeyword } from './mail-keywords'
import { tagColors, tagPresetDefaults } from '../../shared/tag-library'
import type { MailAnnotation } from '../../shared/mail'
export const tagSchema = z.object({
  name: z.string().trim().min(1).max(40),
  color: z.enum(tagColors),
  description: z.string().trim().max(500).default(''),
  bundle: z.boolean().optional(),
  priority: z.int32().optional(),
})
export type Tag = z.infer<typeof tagSchema> & {
  bundle: boolean
  priority: number
  id: number
  count: number
  suggestions: number
}
export const tagActionSchema = z.object({
  messageIds: z.array(z.number().int().positive()).min(1).max(100),
  tagId: z.number().int().positive(),
  action: z.enum(['apply', 'remove', 'accept', 'reject']),
})
export async function listTags(visibleOnly = false) {
  const rows = await db()
    .prepare(
      `${visibleOnly ? `WITH ${heldArrivalsCte}` : ''}
    SELECT t.*,coalesce(COUNT(*) FILTER (WHERE a.state='accepted'),0) AS count,coalesce(COUNT(*) FILTER (WHERE a.state='suggested'),0) AS suggestions
    FROM mail_tags t LEFT JOIN mail_annotations a ON a.account_id=t.account_id AND a.tag_id=t.id
    AND EXISTS(SELECT 1 FROM messages m WHERE ${identitySQL()}=a.identity ${visibleOnly ? `AND ${visibleMail}` : ''})
    GROUP BY t.account_id,t.id ORDER BY t.priority DESC,t.id`,
    )
    .all<Tag>(...(visibleOnly ? [arrivalHoldCutoff()] : []))
  return rows.map(row => ({ ...row, bundle: !!row.bundle, imap_keyword: mailTagKeyword(row) }))
}
export async function tagDefinitions(): Promise<Tag[]> {
  const rows = await db()
    .prepare('SELECT id,name,color,description,bundle,priority,imap_keyword FROM mail_tags ORDER BY name')
    .all<Tag>()
  return rows.map(row => ({
    ...row,
    bundle: !!row.bundle,
    imap_keyword: mailTagKeyword(row),
    count: 0,
    suggestions: 0,
  }))
}
export async function bundleCounts(scope: {
  folder?: string
  /** With a folder: the account it belongs to; alone, all of that account's mail. */
  mailAccountId?: number
  mailboxIds?: number[]
  excludeDraftCopies?: boolean
}) {
  const clauses = [visibleMail]
  const params: (string | number)[] = []
  if (scope.folder) {
    clauses.push('b.path=?')
    params.push(scope.folder)
  }
  if (scope.mailAccountId) {
    clauses.push('b.mail_account_id=?')
    params.push(scope.mailAccountId)
  }
  if (scope.mailboxIds) {
    clauses.push(scope.mailboxIds.length ? `b.id IN (${scope.mailboxIds.map(() => '?').join(',')})` : 'false')
    params.push(...scope.mailboxIds)
  }
  if (scope.excludeDraftCopies) {
    clauses.push(
      'NOT EXISTS(SELECT 1 FROM mail_drafts d WHERE d.message_id=m.message_id OR (d.remote_folder=b.path AND d.remote_uid=m.uid AND d.remote_validity=b.uid_validity))',
    )
  }
  return (await db()
    .prepare(
      `WITH ${heldArrivalsCte}
    SELECT a.tag_id AS id,COUNT(*) FILTER (WHERE a.state='accepted') AS count
    FROM mail_annotations a JOIN messages m ON ${identitySQL()}=a.identity
    JOIN mailboxes b ON b.id=m.mailbox_id WHERE a.state='accepted'
    AND ${clauses.join(' AND ')} GROUP BY a.tag_id`,
    )
    .all(arrivalHoldCutoff(), ...params)) as {
    id: number
    count: number
  }[]
}
export async function serverKeywords(visibleOnly = false) {
  return (await db()
    .prepare(
      `${visibleOnly ? `WITH ${heldArrivalsCte}` : ''}
    SELECT f.value AS keyword,COUNT(*) AS count FROM messages m,jsonb_array_elements_text(m.flags) f
    WHERE substr(f.value,1,1)!=chr(92) AND NOT EXISTS(SELECT 1 FROM mail_tags t WHERE t.imap_keyword=f.value)
    ${visibleOnly ? `AND ${visibleMail}` : ''} GROUP BY f.value ORDER BY count DESC`,
    )
    .all(...(visibleOnly ? [arrivalHoldCutoff()] : []))) as {
    keyword: string
    count: number
  }[]
}
export async function lockTagDefinitions() {
  await db()
    .prepare(
      "SELECT pg_advisory_xact_lock(hashtextextended('postroom:tag-definitions:' || app.current_account()::text,0))",
    )
    .run()
}

export async function saveTag(input: z.infer<typeof tagSchema>, id?: number) {
  return await transaction(async () => {
    await lockTagDefinitions()
    const savedId = await writeTag(input, id)
    await publishEvent('tags', { kind: 'definition', tagId: savedId })
    return { id: savedId }
  })
}

async function writeTag(input: z.infer<typeof tagSchema>, id?: number) {
  const duplicate = await db()
    .prepare('SELECT id FROM mail_tags WHERE name=? AND id!=?')
    .get(input.name, id || 0)
  if (duplicate) throw createError({ statusCode: 409, message: 'A tag with that name already exists.' })
  if (id) {
    if (
      !(
        await db()
          .prepare(
            'UPDATE mail_tags SET name=?,color=?,description=?,bundle=coalesce(?,bundle),priority=coalesce(?,priority) WHERE id=?',
          )
          .run(
            input.name,
            input.color,
            input.description,
            input.bundle === undefined ? null : Number(input.bundle),
            input.priority,
            id,
          )
      ).changes
    ) {
      throw createError({ statusCode: 404, message: 'Tag not found.' })
    }
    return id
  }
  const preset = tagPresetDefaults(input.name)
  const created = await db()
    .prepare(
      `INSERT INTO mail_tags(name,color,description,bundle,priority) VALUES(?,?,?,?,coalesce(?,(
        SELECT GREATEST(-2147483648,LEAST(0,min(priority)::bigint-10)) FROM mail_tags
      )))`,
    )
    .run(
      input.name,
      input.color,
      input.description,
      Number(input.bundle ?? preset?.bundle ?? true),
      input.priority ?? preset?.priority,
    )
  await ensureTagKeyword(created.lastInsertRowid)
  return created.lastInsertRowid
}

const tagIds = z.array(z.number().int().positive())
export const tagOrderSchema = z.object({ previousOrder: tagIds, order: tagIds }).strict()

export async function reorderTags({ previousOrder, order }: z.infer<typeof tagOrderSchema>) {
  return await transaction(async () => {
    await lockTagDefinitions()
    const current = await db()
      .prepare('SELECT id FROM mail_tags ORDER BY priority DESC,id FOR UPDATE')
      .all<{ id: number }>()
    if (
      previousOrder.length !== current.length ||
      current.some(({ id }, index) => id !== previousOrder[index])
    ) {
      throw createError({ statusCode: 409, message: 'Tag order changed. Refresh the list and try again.' })
    }
    const unique = new Set(order)
    if (
      order.length !== current.length ||
      unique.size !== current.length ||
      current.some(({ id }) => !unique.has(id))
    ) {
      throw createError({ statusCode: 400, message: 'Include every tag exactly once.' })
    }
    await db()
      .prepare(
        `UPDATE mail_tags t SET priority=(jsonb_array_length(?::text::jsonb)-r.position+1)*10
       FROM jsonb_array_elements_text(?::text::jsonb) WITH ORDINALITY AS r(id,position)
       WHERE t.id=r.id::bigint`,
      )
      .run(JSON.stringify(order), JSON.stringify(order))
    await publishEvent('tags', { kind: 'definition-order' })
    return { tags: await listTags() }
  })
}
export async function recordAnnotation(
  identity: string,
  tag: {
    id: number
    name: string
  },
  source: 'manual' | 'ai',
  state: 'accepted' | 'suggested' | 'rejected',
  model: string | null = null,
  score: number | null = null,
  reason: string | null = null,
  mirror = true,
) {
  const now = Date.now()
  await db()
    .prepare(
      `INSERT INTO mail_annotations(identity,tag_id,source,state,model,score,reason,updated_at) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(account_id,identity,tag_id) DO UPDATE SET source=excluded.source,state=excluded.state,model=excluded.model,score=excluded.score,reason=excluded.reason,updated_at=excluded.updated_at`,
    )
    .run(identity, tag.id, source, state, model, score, reason, now)
  await db()
    .prepare(
      'INSERT INTO annotation_events(identity,tag_id,tag_name,source,state,model,score,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    )
    .run(identity, tag.id, tag.name, source, state, model, score, reason, now)
  if (mirror && state !== 'suggested') await queueKeyword(identity, tag.id)
  await publishEvent('tags', { tagId: tag.id })
}
export async function changeTags(input: z.infer<typeof tagActionSchema>) {
  return await transaction(async () => {
    const tag = (await db().prepare('SELECT id,name FROM mail_tags WHERE id=?').get(input.tagId)) as
      | {
          id: number
          name: string
        }
      | undefined
    if (!tag) throw createError({ statusCode: 404, message: 'Tag not found.' })
    const identities = [...new Set(await mailIdentities(input.messageIds))]
    for (const identity of identities) {
      const current = await db()
        .prepare('SELECT * FROM mail_annotations WHERE identity=? AND tag_id=?')
        .get<MailAnnotation>(identity, tag.id)
      if (input.action === 'accept' && current?.state !== 'suggested') continue
      await recordAnnotation(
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
export async function annotationHistory(id: number) {
  return await db()
    .prepare(
      'SELECT tag_name,source,state,model,score,reason,created_at FROM annotation_events WHERE identity=? ORDER BY id DESC LIMIT 50',
    )
    .all<MailAnnotation & { tag_name: string; created_at: number }>(await mailIdentity(id))
}
export async function selectionTags(ids: number[]) {
  const identities = [...new Set(await mailIdentities(ids))]
  const rows = identities.length
    ? await db()
        .prepare(
          `SELECT tag_id,count(*) AS n FROM mail_annotations
  WHERE state='accepted' AND identity IN (${identities.map(() => '?').join(',')}) GROUP BY tag_id`,
        )
        .all(...identities)
    : []
  const counts = new Map(rows.map(row => [row.tag_id, row.n]))
  return {
    total: identities.length,
    tags: (await listTags()).map(tag => ({ ...tag, selected: Number(counts.get(tag.id) || 0) })),
  }
}
