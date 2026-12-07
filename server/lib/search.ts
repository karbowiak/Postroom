import { db } from './db'
import { embed } from './embeddings'
import type { ensureEmbeddingIndex } from './embedding-config'
import { embeddingIndex } from './embedding-config'
import { identitySQL } from './mail-identity'
import { annotationHistory } from './tags'
import { classificationEligibility } from './mail-classification-scope'
import {
  arrivalHoldCutoff,
  heldArrivalsCte,
  heldMailboxCounts,
  visibleMail,
  visibleMailboxTotal,
  visibleMailboxUnread,
} from './mail-arrival-readiness'
import type { MailSummary, MailTag } from '../../shared/mail'
type MailRow = Omit<MailSummary, 'flags' | 'attachments' | 'tags' | 'serverKeywords'> & {
  identity: string
  flags: string
  attachments: string
}
type MessageRow = MailRow & {
  uid: number
  mailbox_id: number
  message_id: string | null
  text: string
  size: number
  indexed_at: string
  content_hash: string
}
export interface MailQuery {
  query?: string
  mode?: 'keyword' | 'semantic' | 'hybrid'
  folder?: string
  folders?: string[]
  /** One mail account only; folder paths are then that account's. */
  mailAccountId?: number
  /** Exact mailboxes, e.g. the ones behind a special mailbox across accounts. */
  mailboxIds?: number[]
  sender?: string
  after?: string
  before?: string
  unread?: boolean
  flagged?: boolean
  hasAttachments?: boolean
  tagId?: number
  serverKeyword?: string
  review?: boolean
  limit?: number
  offset?: number
  cursor?: string
}
export function ftsQuery(query: string) {
  return (query.match(/[\p{L}\p{N}_]+/gu) || [])
    .map(term => "'" + term.replaceAll("'", "''") + "':*")
    .join(' & ')
}
export const keywordSearchIds = "public.postroom_search_ids(to_tsquery('simple',unaccent(?)))"
const mailSummaryColumns = `m.id,m.subject,m.sender,m.recipients,m.date,m.snippet,m.flags,m.attachments,${identitySQL()} AS identity,b.path AS folder,b.mail_account_id AS "mailAccountId"`
const pageColumns = `m.id,m.account_id,m.mailbox_id,m.subject,m.sender,m.recipients,m.date,m.snippet,m.flags,m.attachments,${identitySQL()} AS identity`
const pageResultColumns =
  'p.id,p.subject,p.sender,p.recipients,p.date,p.snippet,p.flags,p.attachments,p.identity,b.path AS folder,b.mail_account_id AS "mailAccountId"'
async function decodeRows<T extends MailRow>(rows: T[]) {
  if (!rows.length) return []
  const identities = [...new Set(rows.map(row => row.identity))]
  const [tagRows, keywords] = await Promise.all([
    db()
      .prepare(
        `SELECT a.identity,t.id,t.name,t.color,t.bundle,a.source,a.state,a.model,a.score,a.reason,a.updated_at
   FROM mail_annotations a JOIN mail_tags t ON t.account_id=a.account_id AND t.id=a.tag_id
   WHERE a.identity IN (SELECT jsonb_array_elements_text(?::text::jsonb)) AND a.state!='rejected' ORDER BY t.name`,
      )
      .all<MailTag & { identity: string }>(JSON.stringify(identities)),
    db()
      .prepare('SELECT imap_keyword FROM mail_tags WHERE imap_keyword IS NOT NULL')
      .all<{ imap_keyword: string }>(),
  ])
  const known = new Set(keywords.map(row => row.imap_keyword.toLowerCase()))
  const tags = new Map<string, MailTag[]>()
  for (const { identity: rawIdentity, ...tag } of tagRows) {
    const identity = String(rawIdentity)
    if (!tags.has(identity)) tags.set(identity, [])
    tags.get(identity)!.push({ ...tag, bundle: !!tag.bundle })
  }
  return rows.map(({ identity, flags: encodedFlags, attachments: encodedAttachments, ...row }) => {
    const flags = JSON.parse(encodedFlags) as string[]
    return {
      ...row,
      flags,
      serverKeywords: flags.filter(flag => !flag.startsWith('\\') && !known.has(flag.toLowerCase())),
      tags: tags.get(identity) || [],
      attachments: JSON.parse(encodedAttachments) as MailSummary['attachments'],
    }
  })
}
/**
 * Which mailboxes a query covers: one mail account, one folder or a set of folders. Several accounts
 * can share a path (each has an INBOX), so folders match as sets.
 */
function mailboxWhere(input: Pick<MailQuery, 'folder' | 'folders' | 'mailAccountId' | 'mailboxIds'>) {
  const paths = input.folder ? [input.folder] : input.folders
  const conditions: string[] = []
  const params: (string | number)[] = []
  if (input.mailAccountId) {
    conditions.push('mail_account_id=?')
    params.push(input.mailAccountId)
  }
  if (paths) {
    conditions.push(paths.length ? `path IN (${paths.map(() => '?').join(',')})` : 'false')
    params.push(...paths)
  }
  if (input.mailboxIds) {
    conditions.push(
      input.mailboxIds.length ? `id IN (${input.mailboxIds.map(() => '?').join(',')})` : 'false',
    )
    params.push(...input.mailboxIds)
  }
  return { conditions, params }
}
export async function filters(input: MailQuery) {
  const clauses: string[] = []
  const params: (string | number)[] = []
  const where = mailboxWhere(input)
  if (where.conditions.length) {
    clauses.push(`m.mailbox_id IN (SELECT id FROM mailboxes WHERE ${where.conditions.join(' AND ')})`)
    params.push(...where.params)
  }
  if (input.sender) {
    clauses.push("m.sender ILIKE ? ESCAPE '\\'")
    params.push('%' + input.sender.replace(/[\\%_]/g, '\\$&') + '%')
  }
  if (input.after) {
    clauses.push('m.date>=?')
    params.push(new Date(input.after).toISOString())
  }
  if (input.before) {
    clauses.push('m.date<?')
    params.push(new Date(input.before).toISOString())
  }
  if (input.unread !== undefined) clauses.push(input.unread ? 'NOT m.is_read' : 'm.is_read')
  if (input.flagged !== undefined) clauses.push(input.flagged ? 'm.is_flagged' : 'NOT m.is_flagged')
  if (input.hasAttachments !== undefined) {
    clauses.push(input.hasAttachments ? 'm.has_attachments' : 'NOT m.has_attachments')
  }
  if (input.tagId) {
    clauses.push(
      `EXISTS(SELECT 1 FROM mail_annotations a WHERE a.identity=${identitySQL()} AND a.tag_id=? AND a.state='accepted')`,
    )
    params.push(input.tagId)
  }
  if (input.serverKeyword) {
    clauses.push('m.flags @> ?::text::jsonb')
    params.push(JSON.stringify([input.serverKeyword]))
  }
  if (input.review !== undefined) {
    const eligible = await classificationEligibility()
    clauses.push(
      `${input.review ? '' : 'NOT '}(${eligible.sql} AND EXISTS(SELECT 1 FROM mail_annotations a WHERE a.identity=${identitySQL()} AND a.state='suggested'))`,
    )
    params.push(...eligible.params)
  }
  return { sql: clauses.length ? ' AND ' + clauses.join(' AND ') : '', params }
}

type ActiveIndex = Awaited<ReturnType<typeof ensureEmbeddingIndex>>
type MailFilter = Awaited<ReturnType<typeof filters>>
async function mailboxMailCount(input: MailQuery, cutoff?: number) {
  const holding = cutoff !== undefined
  const indexed = holding ? visibleMailboxTotal : 'b.indexed_count'
  const unread = holding ? visibleMailboxUnread : 'b.unread_count'
  const value = input.unread === undefined ? indexed : input.unread ? unread : `(${indexed})-(${unread})`
  const scope = mailboxWhere(input)
  const where = scope.conditions.length ? `WHERE ${scope.conditions.join(' AND ')}` : ''
  const withHeld = holding ? `WITH ${heldArrivalsCte}` : ''
  const join = holding ? heldMailboxCounts : ''
  const total = await db()
    .prepare(`${withHeld} SELECT coalesce(sum(${value}),0)::bigint AS n FROM mailboxes b ${join} ${where}`)
    .one<{ n: number }>(...(holding ? [cutoff] : []), ...scope.params)
  return Number(total.n)
}

async function eligibleMailCount(input: MailQuery, filter: MailFilter, total: number, cutoff?: number) {
  if (!filter.sql && cutoff === undefined) return total
  if (
    !input.sender &&
    !input.after &&
    !input.before &&
    input.flagged === undefined &&
    input.hasAttachments === undefined &&
    !input.tagId &&
    !input.serverKeyword &&
    input.review === undefined
  ) {
    return await mailboxMailCount(input, cutoff)
  }
  return Number(
    (
      await db()
        .prepare(
          cutoff === undefined
            ? `SELECT count(*) AS n FROM messages m WHERE true${filter.sql}`
            : `WITH ${heldArrivalsCte} SELECT count(*) AS n FROM messages m WHERE ${visibleMail}${filter.sql}`,
        )
        .one<{ n: number }>(...(cutoff === undefined ? [] : [cutoff]), ...filter.params)
    ).n,
  )
}
async function semanticMatches(
  index: ActiveIndex,
  filter: MailFilter,
  from: string,
  encoded: string,
  eligible: number,
  limit: number,
) {
  const exact = () =>
    db()
      .prepare(
        `SELECT ${mailSummaryColumns},min(v.embedding <=> ?::vector) AS distance ${from}
  JOIN chunks c ON c.account_id=m.account_id AND c.message_id=m.id
  JOIN embeddings v ON v.account_id=c.account_id AND v.chunk_id=c.id AND v.index_key=?
  WHERE true${filter.sql} GROUP BY m.account_id,m.id,b.path,b.mail_account_id ORDER BY distance,m.id LIMIT 200`,
      )
      .all<MailRow>(encoded, index.key, ...filter.params)
  if (eligible < 5000) return exact()
  const { currentAccount } = await import('./accounts')
  const { transaction } = await import('./db')
  const account = (await currentAccount())!
  const rows = await transaction(async () => {
    await db().exec(
      "SET LOCAL hnsw.iterative_scan='strict_order'; SET LOCAL hnsw.ef_search=200; SET LOCAL hnsw.max_scan_tuples=100000",
    )
    const eligibleFilter = filter.sql
      ? `AND EXISTS(SELECT 1 FROM chunks ec
    JOIN messages m ON m.account_id=ec.account_id AND m.id=ec.message_id
    JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
    WHERE ec.account_id=e.account_id AND ec.id=e.chunk_id${filter.sql})`
      : ''
    return db()
      .prepare(
        `WITH candidates AS MATERIALIZED (
    SELECT e.chunk_id,e.embedding FROM embeddings e
    WHERE e.account_id=?::uuid AND e.index_key=? ${eligibleFilter}
    ORDER BY binary_quantize(e.embedding)::bit(4096) <~> binary_quantize(?::vector)::bit(4096)
    LIMIT 1000
   ) SELECT ${mailSummaryColumns},min(v.embedding <=> ?::vector) AS distance
   FROM candidates v JOIN chunks c ON c.id=v.chunk_id JOIN messages m ON m.account_id=c.account_id AND m.id=c.message_id
   JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
   GROUP BY m.account_id,m.id,b.path,b.mail_account_id ORDER BY distance,m.id LIMIT 200`,
      )
      .all<MailRow>(account.id, index.key, ...filter.params, encoded, encoded)
  })
  // Sparse filters and highly repetitive documents can underfill an ANN candidate pool.
  // Use exact filtered ranking in that case, preserving complete small result sets.
  return rows.length < Math.min(limit, eligible) ? exact() : rows
}
function nextPageOffset(offset: number, limit: number, total: number) {
  return offset + limit < total ? offset + limit : null
}
async function recentMailPage(filter: MailFilter, limit: number, offset: number, cutoff?: number) {
  const rows = await db()
    .prepare(
      `WITH ${cutoff === undefined ? '' : `${heldArrivalsCte},`}
      page AS MATERIALIZED(SELECT ${pageColumns} FROM messages m WHERE ${cutoff === undefined ? 'true' : visibleMail}${filter.sql}
      ORDER BY m.date DESC,m.id DESC LIMIT ? OFFSET ?)
      SELECT ${pageResultColumns} FROM page p JOIN mailboxes b ON b.account_id=p.account_id AND b.id=p.mailbox_id
      ORDER BY p.date DESC,p.id DESC`,
    )
    .all<MailRow>(...(cutoff === undefined ? [] : [cutoff]), ...filter.params, limit, offset)
  return await decodeRows(rows)
}

export async function listMail(input: MailQuery) {
  return await searchMail(input, arrivalHoldCutoff())
}

export async function searchMail(input: MailQuery, cutoff?: number) {
  const limit = Math.min(100, Math.max(1, input.limit ?? 30))
  const offset = Math.max(0, input.offset ?? 0)
  const filter = await filters(input)
  const term = ftsQuery(input.query || '')
  const mode = input.mode || 'keyword'
  const warnings: string[] = []
  const boxes = await db()
    .prepare(
      `SELECT count(*) AS count,coalesce(sum(indexed_count)::double precision,0) AS indexed,
  coalesce(sum(remote_count)::double precision,0) AS remote,count(*) FILTER(WHERE synced_at IS NULL OR error IS NOT NULL) AS unfinished FROM mailboxes`,
    )
    .one<{ count: number; indexed: number; remote: number; unfinished: number }>()
  const coverage = {
    indexedMessages: boxes.indexed,
    remoteMessages: boxes.remote,
    complete: boxes.count > 0 && !boxes.unfinished && boxes.indexed >= boxes.remote,
  }
  const from = 'FROM messages m JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id'
  let lexical: MailRow[] = []
  let semantic: MailRow[] = []
  if (!term) {
    const total = await eligibleMailCount(input, filter, Number(boxes.indexed), cutoff)
    return {
      messages: await recentMailPage(filter, limit, offset, cutoff),
      total,
      nextOffset: nextPageOffset(offset, limit, total),
      mode: 'recent',
      warnings,
      coverage,
    }
  }
  if (mode !== 'semantic') {
    const condition = `m.id IN (SELECT id FROM ${keywordSearchIds})`
    const total = (
      await db()
        .prepare(
          filter.sql
            ? `SELECT count(*) AS n FROM messages m WHERE ${condition}${filter.sql}`
            : `SELECT count(*) AS n FROM ${keywordSearchIds}`,
        )
        .one<{ n: number }>(term, ...filter.params)
    ).n as number
    lexical = await db()
      .prepare(
        `WITH page AS MATERIALIZED(SELECT ${pageColumns},ts_rank_cd(m.search_document,to_tsquery('simple',unaccent(?))) AS rank
   FROM messages m WHERE ${condition}${filter.sql} ORDER BY rank DESC,m.id LIMIT ? OFFSET ?)
   SELECT ${pageResultColumns},p.rank FROM page p JOIN mailboxes b ON b.account_id=p.account_id AND b.id=p.mailbox_id ORDER BY p.rank DESC,p.id`,
      )
      .all<MailRow>(
        term,
        term,
        ...filter.params,
        mode === 'keyword' ? limit : 200,
        mode === 'keyword' ? offset : 0,
      )
    if (mode === 'keyword') {
      return {
        messages: await decodeRows(lexical),
        total,
        nextOffset: nextPageOffset(offset, limit, total),
        mode,
        warnings,
        coverage,
      }
    }
  }
  const index = await embeddingIndex()
  if (!index.settings.enabled) {
    if (mode === 'semantic') throw new Error('Semantic search is disabled')
    warnings.push('Embeddings are disabled; returning keyword matches')
  } else {
    const count = (
      await db()
        .prepare('SELECT count(*) AS n FROM embeddings WHERE index_key=?')
        .one<{ n: number }>(index.key)
    ).n as number
    if (!count) {
      if (mode === 'semantic') {
        throw new Error('No embeddings indexed yet; use keyword search while the queue runs')
      }
      warnings.push('No embeddings indexed yet; returning keyword matches')
    } else {
      try {
        const [vector] = await embed([input.query!], 'query', index.settings)
        if ((await embeddingIndex()).key !== index.key) {
          throw new Error('The embedding index changed during search. Try again.')
        }
        semantic = await semanticMatches(
          index,
          filter,
          from,
          JSON.stringify(vector),
          await eligibleMailCount(input, filter, boxes.indexed),
          limit,
        )
        const chunks = (await db().prepare('SELECT count(*) AS n FROM chunks').one<{ n: number }>())
          .n as number
        if (count < chunks) {
          warnings.push(`Semantic index is incomplete: ${count} of ${chunks} chunks embedded`)
        }
      } catch (error) {
        if (mode === 'semantic') throw error
        warnings.push('Semantic search unavailable; returning keyword matches')
      }
    }
  }
  const scores = new Map<
    number,
    {
      row: MailRow
      score: number
    }
  >()
  for (const rows of [lexical, semantic]) {
    rows.forEach((row, i) => {
      const current = scores.get(row.id) || { row, score: 0 }
      current.score += 1 / (60 + i + 1)
      scores.set(row.id, current)
    })
  }
  const ranked = [...scores.values()].sort((a, b) => b.score - a.score || b.row.id - a.row.id)
  const rows = ranked.slice(offset, offset + limit).map(({ row, score }) => ({ ...row, score }))
  return {
    messages: await decodeRows(rows),
    total: ranked.length,
    candidateLimit: 200,
    nextOffset: nextPageOffset(offset, limit, ranked.length),
    mode,
    warnings,
    coverage,
  }
}
export async function getMail(id: number, offset = 0, length = 20000) {
  const row = await db()
    .prepare(
      `SELECT ${mailSummaryColumns},m.uid,m.mailbox_id,m.message_id,m.text,m.size,m.indexed_at,m.content_hash
  FROM messages m JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id WHERE m.id=?`,
    )
    .get<MessageRow>(id)
  if (!row) throw new Error('Message not found')
  const decoded = (await decodeRows([row]))[0]!
  return {
    ...decoded,
    history: await annotationHistory(id),
    text: row.text.slice(offset, offset + length),
    textLength: row.text.length,
    nextOffset: row.text.length > offset + length ? offset + length : null,
  }
}
export type MailSearchResult = Awaited<ReturnType<typeof searchMail>>
export type MailMessage = Awaited<ReturnType<typeof getMail>>
