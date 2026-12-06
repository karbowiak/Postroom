import { db } from './db'
import { classificationEligibility } from './mail-classification-scope'
import { mailRoleGroups } from './mail-collections'
import { ftsQuery, keywordSearchIds } from './search'
import {
  mailFileKindRules,
  type MailFileFolder,
  type MailFileKind,
  type mailFileSorts,
} from '../../shared/mail-files'
import type { MailRole } from '../../shared/mail-folders'

export type MailFileQuery = {
  query?: string
  kind?: MailFileKind
  /** First day, inclusive, as `YYYY-MM-DD` in UTC. */
  after?: string
  /** Last day, inclusive, as `YYYY-MM-DD` in UTC. */
  before?: string
  person?: string
  mailAccountId?: number
  folder?: MailFileFolder
  direction?: 'received' | 'sent'
  sort?: (typeof mailFileSorts)[number]
  order?: 'asc' | 'desc'
  limit: number
  offset: number
}
type Clauses = { sql: string[]; params: (string | number)[] }
type MailFileRow = {
  messageId: number
  index: number
  filename: string
  contentType: string
  size: number | string
  kind: MailFileKind
  date: Date | string
  subject: string
  sender: string
  recipients: string
  folder: string
  mailAccountId: number | null
  sent: boolean
}

// The rules are constants with no quotes, so they can be SQL literals and keep the query plan stable.
function literal(value: string) {
  if (!/^[a-z0-9./+-]+$/.test(value)) throw new Error('Unsafe file kind rule')
  return `'${value}'`
}
const literals = (values: string[]) => `ARRAY[${values.map(literal).join(',')}]::text[]`
const kindSQL = (() => {
  const type = "lower(coalesce(f.value->>'contentType',''))"
  const extension = "lower(coalesce(substring(f.value->>'filename' from '\\.([^.]+)$'),''))"
  const cases = Object.entries(mailFileKindRules).map(([kind, rule]) => {
    const families = rule.types.filter(item => item.endsWith('/'))
    const exact = rule.types.filter(item => !item.endsWith('/'))
    const tests = [`${extension} = ANY(${literals(rule.extensions)})`]
    if (exact.length) tests.push(`${type} = ANY(${literals(exact)})`)
    for (const family of families) tests.push(`starts_with(${type}, ${literal(family)})`)
    return `WHEN ${tests.join(' OR ')} THEN '${kind}'`
  })
  return `CASE ${cases.join(' ')} ELSE 'other' END`
})()

function inList(column: string, ids: number[], negate = false) {
  if (!ids.length) return negate ? 'true' : 'false'
  return `${column} ${negate ? 'NOT ' : ''}IN (${ids.map(() => '?').join(',')})`
}
function like(value: string) {
  return '%' + value.replace(/[\\%_]/g, '\\$&') + '%'
}
function nextDay(day: string) {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString()
}

/** Junk never shows. Drafts and the outbox are not mail sent or received, and Trash shows only on request. */
async function folderClauses(input: MailFileQuery, out: Clauses) {
  const roles = new Map<MailRole, number[]>(
    (await mailRoleGroups()).map(group => [group.role, group.ids] as const),
  )
  const ids = (role: MailRole) => roles.get(role) || []
  const hidden = [...ids('drafts'), ...ids('outbox'), ...(input.folder === 'trash' ? [] : ids('trash'))]
  out.sql.push(inList('m.mailbox_id', hidden, true))
  out.params.push(...hidden)
  const junk = await classificationEligibility('m')
  out.sql.push(junk.sql)
  out.params.push(...junk.params)
  if (input.folder === 'inbox') out.sql.push("upper(b.path)='INBOX'")
  if (input.folder === 'sent' || input.folder === 'archive' || input.folder === 'trash') {
    out.sql.push(inList('m.mailbox_id', ids(input.folder)))
    out.params.push(...ids(input.folder))
  }
  if (input.folder === 'other') {
    const named = [...ids('sent'), ...ids('archive'), ...ids('trash')]
    out.sql.push("upper(b.path)<>'INBOX'", inList('m.mailbox_id', named, true))
    out.params.push(...named)
  }
  if (input.direction) {
    out.sql.push(inList('m.mailbox_id', ids('sent'), input.direction === 'received'))
    out.params.push(...ids('sent'))
  }
  return ids('sent')
}
function messageClauses(input: MailFileQuery, out: Clauses) {
  if (input.mailAccountId) {
    out.sql.push('b.mail_account_id=?')
    out.params.push(input.mailAccountId)
  }
  if (input.after) {
    out.sql.push('m.date>=?')
    out.params.push(new Date(`${input.after}T00:00:00Z`).toISOString())
  }
  if (input.before) {
    out.sql.push('m.date<?')
    out.params.push(nextDay(input.before))
  }
  if (input.person) {
    out.sql.push("(m.sender ILIKE ? ESCAPE '\\' OR m.recipients ILIKE ? ESCAPE '\\')")
    out.params.push(like(input.person), like(input.person))
  }
}
function fileClauses(input: MailFileQuery, out: Clauses) {
  if (input.query) {
    const filename = "filename ILIKE ? ESCAPE '\\'"
    const term = ftsQuery(input.query)
    out.sql.push(term ? `(${filename} OR "messageId" IN (SELECT id FROM ${keywordSearchIds}))` : filename)
    out.params.push(like(input.query))
    if (term) out.params.push(term)
  }
  if (input.kind) {
    out.sql.push('kind=?')
    out.params.push(input.kind)
  }
}
function orderBy(input: MailFileQuery) {
  const direction = (input.order || (input.sort === 'name' ? 'asc' : 'desc')) === 'asc' ? 'ASC' : 'DESC'
  const column = input.sort === 'name' ? 'lower(filename)' : input.sort === 'size' ? 'size' : 'date'
  return `${column} ${direction},date DESC,"messageId" DESC,"index"`
}

/**
 * Attachments across the user's mail, from the metadata that sync stores with each message.
 * Nothing is downloaded: previews and downloads fetch one attachment when a user opens it.
 */
export async function listMailFiles(input: MailFileQuery) {
  const message: Clauses = { sql: ['m.has_attachments'], params: [] }
  const sentIds = await folderClauses(input, message)
  messageClauses(input, message)
  const file: Clauses = { sql: [], params: [] }
  fileClauses(input, file)
  const order = orderBy(input)
  // Keep the total when the requested page is empty.
  const rows = await db()
    .prepare(
      `WITH files AS (
        SELECT m.id AS "messageId",coalesce((f.value->>'index')::int,f.ord::int-1) AS "index",
          coalesce(nullif(f.value->>'filename',''),'attachment') AS filename,
          coalesce(nullif(f.value->>'contentType',''),'application/octet-stream') AS "contentType",
          coalesce((f.value->>'size')::numeric,0)::bigint AS size,${kindSQL} AS kind,
          m.date,m.subject,m.sender,m.recipients,b.path AS folder,b.mail_account_id AS "mailAccountId",
          ${inList('m.mailbox_id', sentIds)} AS sent
        FROM messages m JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
        CROSS JOIN LATERAL jsonb_array_elements(m.attachments) WITH ORDINALITY f(value,ord)
        WHERE ${message.sql.join(' AND ')} AND f.value->'inline' IS DISTINCT FROM 'true'::jsonb
      ), matches AS MATERIALIZED (
        SELECT * FROM files ${file.sql.length ? 'WHERE ' + file.sql.join(' AND ') : ''}
      )
      SELECT page.*,total FROM (SELECT count(*) AS total FROM matches) totals
      LEFT JOIN (SELECT * FROM matches ORDER BY ${order} LIMIT ? OFFSET ?) page ON true
      ORDER BY ${order}`,
    )
    .all<(MailFileRow | { messageId: null }) & { total: number | string }>(
      ...sentIds,
      ...message.params,
      ...file.params,
      input.limit,
      input.offset,
    )
  return {
    files: rows
      .filter(row => row.messageId !== null)
      .map(({ total: _total, date, size, messageId, mailAccountId, ...row }) => ({
        ...row,
        messageId: Number(messageId),
        mailAccountId: mailAccountId == null ? null : Number(mailAccountId),
        size: Number(size),
        date: new Date(date).toISOString(),
      })),
    total: Number(rows[0]!.total),
    offset: input.offset,
    limit: input.limit,
  }
}
