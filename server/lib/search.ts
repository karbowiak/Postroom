import { db } from './db'
import { embed } from './embeddings'
import { ensureEmbeddingIndex, embeddingIndex } from './embedding-config'
import { identitySQL } from './mail-identity'
import { annotations, annotationHistory } from './tags'
import { classificationEligibility } from './mail-classification-scope'

export interface MailQuery {
  query?: string
  mode?: 'keyword' | 'semantic' | 'hybrid'
  folder?: string
  folders?: string[]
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
}
export function ftsQuery(query: string) {
  // Treat user input as words, never as executable FTS syntax.
  return (query.match(/[\p{L}\p{N}_]+/gu) || []).map(term => `"${term}"*`).join(' AND ')
}
const columns = `m.id,m.subject,m.sender,m.recipients,m.date,m.snippet,m.flags,m.attachments,${identitySQL()} AS identity,b.path AS folder`
function decodeRow(row: any) {
  const { identity, ...data } = row
  const flags = JSON.parse(row.flags)
  return {
    ...data,
    flags,
    serverKeywords: flags.filter(
      (flag: string) =>
        !flag.startsWith('\\') &&
        !db().prepare('SELECT 1 FROM mail_tags WHERE imap_keyword=? COLLATE NOCASE').get(flag),
    ),
    tags: annotations(identity),
    attachments: JSON.parse(row.attachments),
  }
}
/** A LIKE pattern matching the keyword as a JSON string inside the stored flags array. */
function likeKeyword(keyword: string) {
  return `%${JSON.stringify(keyword).replace(/[\\%_]/g, match => `\\${match}`)}%`
}
function filters(input: MailQuery) {
  const clauses: string[] = []
  const params: any[] = []
  if (input.folder) {
    clauses.push('b.path=?')
    params.push(input.folder)
  }
  if (input.folders) {
    clauses.push(input.folders.length ? `b.path IN (${input.folders.map(() => '?').join(',')})` : '0')
    params.push(...input.folders)
  }
  if (input.sender) {
    clauses.push("m.sender LIKE ? ESCAPE '\\'")
    params.push(`%${input.sender.replace(/[\\%_]/g, '\\$&')}%`)
  }
  if (input.after) {
    clauses.push('m.date>=?')
    params.push(new Date(input.after).toISOString())
  }
  if (input.before) {
    clauses.push('m.date<?')
    params.push(new Date(input.before).toISOString())
  }
  if (input.unread !== undefined) {
    clauses.push(
      input.unread
        ? `NOT EXISTS(SELECT 1 FROM json_each(m.flags) WHERE value='\\Seen')`
        : `EXISTS(SELECT 1 FROM json_each(m.flags) WHERE value='\\Seen')`,
    )
  }
  if (input.flagged !== undefined) {
    clauses.push(
      `${input.flagged ? '' : 'NOT '}EXISTS(SELECT 1 FROM json_each(m.flags) WHERE value='\\Flagged')`,
    )
  }
  if (input.hasAttachments !== undefined) {
    clauses.push(`json_array_length(m.attachments)${input.hasAttachments ? '>' : '='}0`)
  }
  if (input.tagId) {
    clauses.push(
      `EXISTS(SELECT 1 FROM mail_annotations a WHERE a.identity=${identitySQL()} AND a.tag_id=? AND a.state='accepted')`,
    )
    params.push(input.tagId)
  }
  if (input.serverKeyword) {
    // Collect matching ids first: a cheap text prefilter on the covering (mailbox_id, flags) index,
    // then the exact JSON check. Filtering row by row while walking the date index parses every
    // message for rare keywords (hundreds of ms); this stays a few ms for any keyword.
    clauses.push(
      `m.id IN (SELECT k.id FROM messages k WHERE k.flags LIKE ? ESCAPE '\\' AND EXISTS(SELECT 1 FROM json_each(k.flags) WHERE value=?))`,
    )
    params.push(likeKeyword(input.serverKeyword), input.serverKeyword)
  }
  if (input.review !== undefined) {
    const eligible = classificationEligibility()
    clauses.push(
      `${input.review ? '' : 'NOT '}(${eligible.sql} AND EXISTS(SELECT 1 FROM mail_annotations a WHERE a.identity=${identitySQL()} AND a.state='suggested'))`,
    )
    params.push(...eligible.params)
  }
  return { sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params }
}

export async function searchMail(input: MailQuery) {
  const { table: vectorTable, settings: embeddingConfig, key: embeddingKey } = ensureEmbeddingIndex()
  const limit = Math.min(100, Math.max(1, input.limit ?? 30))
  const offset = Math.max(0, input.offset ?? 0)
  const filter = filters(input)
  const term = ftsQuery(input.query || '')
  const mode = input.mode || 'keyword'
  const warnings: string[] = []
  const indexed = (db().prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n
  const boxes = db()
    .prepare(
      'SELECT COUNT(*) AS count,COALESCE(SUM(remote_count),0) AS remote,SUM(CASE WHEN synced_at IS NULL OR error IS NOT NULL THEN 1 ELSE 0 END) AS unfinished FROM mailboxes',
    )
    .get() as { count: number; remote: number; unfinished: number }
  const coverage = {
    indexedMessages: indexed,
    remoteMessages: boxes.remote,
    complete: boxes.count > 0 && !boxes.unfinished && indexed >= boxes.remote,
  }
  let lexical: any[] = []
  let semantic: any[] = []
  const from = 'FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id'
  if (!term) {
    const total = (
      db()
        .prepare(`SELECT COUNT(*) AS n ${from} WHERE 1=1${filter.sql}`)
        .get(...filter.params) as { n: number }
    ).n
    const rows = db()
      .prepare(
        `SELECT ${columns} ${from} WHERE 1=1${filter.sql} ORDER BY m.date DESC,m.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...filter.params, limit, offset)
    return {
      messages: rows.map(decodeRow),
      total,
      nextOffset: offset + limit < total ? offset + limit : null,
      mode: 'recent',
      warnings,
      coverage,
    }
  }
  if (mode !== 'semantic') {
    const total = (
      db()
        .prepare(
          `SELECT COUNT(*) AS n ${from} JOIN messages_fts ON messages_fts.rowid=m.id WHERE messages_fts MATCH ?${filter.sql}`,
        )
        .get(term, ...filter.params) as { n: number }
    ).n
    lexical = db()
      .prepare(
        `SELECT ${columns},bm25(messages_fts,6,3,1,1) AS rank ${from} JOIN messages_fts ON messages_fts.rowid=m.id WHERE messages_fts MATCH ?${filter.sql} ORDER BY rank,m.id LIMIT ? OFFSET ?`,
      )
      .all(term, ...filter.params, mode === 'keyword' ? limit : 200, mode === 'keyword' ? offset : 0)
    if (mode === 'keyword') {
      return {
        messages: lexical.map(decodeRow),
        total,
        nextOffset: offset + limit < total ? offset + limit : null,
        mode,
        warnings,
        coverage,
      }
    }
  }
  if (!embeddingConfig.enabled) {
    if (mode === 'semantic') throw new Error('Semantic search is disabled')
    warnings.push('Embeddings are disabled; returning keyword matches')
  } else {
    const count = (db().prepare(`SELECT COUNT(*) AS n FROM ${vectorTable}`).get() as { n: number }).n
    if (!count) {
      if (mode === 'semantic') {
        throw new Error('No embeddings indexed yet; use keyword search while the queue runs')
      }
      warnings.push('No embeddings indexed yet; returning keyword matches')
    } else {
      try {
        const [vector] = await embed([input.query!], 'query', embeddingConfig)
        if (embeddingIndex().key !== embeddingKey) {
          throw new Error('The embedding index changed during search. Try again.')
        }
        // Filter before ranking. A global top-k followed by filtering can silently miss folder/date matches.
        semantic = db()
          .prepare(
            `SELECT ${columns},MIN(vec_distance_cosine(v.embedding,?)) AS distance ${from}
          JOIN chunks c ON c.message_id=m.id JOIN ${vectorTable} v ON v.chunk_id=c.id
          WHERE 1=1${filter.sql} GROUP BY m.id ORDER BY distance,m.id LIMIT 200`,
          )
          .all(new Float32Array(vector!), ...filter.params)
        const chunks = (db().prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n
        if (count < chunks) {
          warnings.push(`Semantic index is incomplete: ${count} of ${chunks} chunks embedded`)
        }
      } catch (error) {
        if (mode === 'semantic') throw error
        warnings.push('Semantic search unavailable; returning keyword matches')
      }
    }
  }
  const scores = new Map<number, { row: any; score: number }>()
  for (const list of [lexical, semantic]) {
    list.forEach((row, index) => {
      const current = scores.get(row.id) || { row, score: 0 }
      current.score += 1 / (60 + index + 1)
      scores.set(row.id, current)
    })
  }
  const ranked = [...scores.values()].sort((a, b) => b.score - a.score || b.row.id - a.row.id)
  return {
    messages: ranked.slice(offset, offset + limit).map(({ row, score }) => ({ ...decodeRow(row), score })),
    total: ranked.length,
    candidateLimit: 200,
    nextOffset: offset + limit < ranked.length ? offset + limit : null,
    mode,
    warnings,
    coverage,
  }
}

export function getMail(id: number, offset = 0, length = 20_000) {
  const row = db()
    .prepare(
      `SELECT m.*,${identitySQL()} AS identity,b.path AS folder FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id WHERE m.id=?`,
    )
    .get(id) as any
  if (!row) throw new Error('Message not found')
  const text = row.text as string
  return {
    ...decodeRow(row),
    history: annotationHistory(id),
    text: text.slice(offset, offset + length),
    textLength: text.length,
    nextOffset: text.length > offset + length ? offset + length : null,
  }
}
