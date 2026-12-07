import { createError } from 'h3'
import { z } from 'zod'
import { db } from './db'
import { roleMailboxIds } from './mail-collections'
import { filters } from './search'
import { arrivalHoldCutoff, heldArrivalsCte, visibleMail } from './mail-arrival-readiness'
import type { TagColor } from '../../shared/tag-library'
import type { MailHighlight } from '../../shared/mail-highlight'
import { mailCardHighlights } from './mail-card-images'

// Keep in sync with the workspace display zone.
export const mailDayZone = 'Europe/Copenhagen'
const localDay = (date: string) => `(${date} AT TIME ZONE '${mailDayZone}')::date`
const midnight = (day: string) => `(${day}::timestamp AT TIME ZONE '${mailDayZone}')`
const cursorDate = 'to_char(m.date AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\')'
export const mailDay = z.iso.date()
const rowLimit = 50
const byteLimit = 100 * 1024

const queryBoolean = z
  .enum(['true', 'false'])
  .transform(value => value === 'true')
  .optional()
const queryId = z.coerce.number().int().positive()
const listScope = {
  mailAccountId: queryId.optional(),
  unread: queryBoolean,
  flagged: queryBoolean,
  hasAttachments: queryBoolean,
  tagId: queryId.optional(),
  folder: z.string().min(1).max(512).optional(),
  collection: z.enum(['sent', 'junk', 'trash', 'archive']).optional(),
  cursor: z.base64url().max(512).optional(),
}
export const groupedMailSchema = z
  .object(listScope)
  .strict()
  .refine(value => !value.folder || !value.collection, 'Choose a folder or a collection.')
export const bundleMembersSchema = z
  .object({
    ...listScope,
    day: mailDay,
    bundleTagId: queryId,
  })
  .strict()
  .refine(value => !value.folder || !value.collection, 'Choose a folder or a collection.')
  .refine(value => !value.tagId, 'Tag filters have no bundles.')

const positionSchema = z.object({ date: z.iso.datetime(), id: z.int().positive() })
const groupCursorSchema = z
  .object({
    day: mailDay,
    ceiling: z.int().nonnegative(),
    position: positionSchema.optional(),
  })
  .strict()
const memberCursorSchema = z
  .object({
    ceiling: z.int().nonnegative(),
    position: positionSchema,
  })
  .strict()
type GroupCursor = z.infer<typeof groupCursorSchema>

function readCursor<T>(value: string | undefined, schema: z.ZodType<T>): T | undefined {
  if (!value) return
  try {
    return schema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')))
  } catch {
    throw createError({ statusCode: 400, message: 'Invalid mail page cursor.' })
  }
}

function writeCursor(cursor: GroupCursor | z.infer<typeof memberCursorSchema>) {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

type ListScope = z.infer<z.ZodObject<typeof listScope>>
async function listFilters(input: ListScope) {
  return await filters({
    ...input,
    mailboxIds: input.collection ? await roleMailboxIds(input.collection, input.mailAccountId) : undefined,
  })
}

export function dayBounds(from: string, lastDay: string = from) {
  return `m.date>=${midnight(from)} AND m.date<${midnight(`(${lastDay}::date+1)`)}`
}

// A copy participates via accepted annotations on its stored identity.
function winnerJoin(tags = 'mail_tags') {
  return `LEFT JOIN LATERAL (
  SELECT t.id FROM mail_annotations a JOIN ${tags} t
    ON t.account_id=a.account_id AND t.id=a.tag_id
  WHERE a.account_id=m.account_id AND a.identity=m.identity AND a.state='accepted' AND t.bundle=1
  ORDER BY t.priority DESC,t.id LIMIT 1
) winner ON true`
}
export const winningBundleJoin = winnerJoin()

function mailCeiling(ceiling?: number) {
  const maxId = '(SELECT max(id) FROM messages WHERE account_id=(SELECT app.current_account()))'
  return {
    sql: `SELECT ${ceiling === undefined ? `coalesce(${maxId},0)` : '?::bigint'} AS max_id`,
    params: ceiling === undefined ? [] : [ceiling],
  }
}

function groupDayWindow(cursor?: GroupCursor) {
  if (cursor?.position) {
    return {
      cutoff: `SELECT ${midnight('?::date')} AS earliest`,
      cutoffParams: [cursor.day],
      upper: ` AND m.date<${midnight('(?::date+1)')}`,
      upperParams: [cursor.day],
    }
  }
  const upper = cursor ? ` AND m.date<${midnight('?::date')}` : ''
  return {
    cutoff: `SELECT ${midnight(localDay('min(date)'))} AS earliest FROM probe`,
    cutoffParams: [],
    upper,
    upperParams: cursor ? [cursor.day] : [],
  }
}

const displayColumns =
  'm.id,m.date,left(m.sender,256) AS sender,left(m.subject,256) AS subject,b.mail_account_id AS "mailAccountId"'
const messageColumns =
  'left(m.snippet,240) AS snippet,NOT m.is_read AS unread,m.is_flagged AS starred,m.has_attachments AS "hasAttachments",badge.tags,badge.tag_count'

function cardTags(condition = 'true') {
  return `LEFT JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_object('id',id,'name',name,'color',color,'state',state) ORDER BY name,id) AS tags,
      coalesce(max(tag_count),0) AS tag_count
    FROM (
      SELECT t.id,left(t.name::text,40) AS name,left(t.color,24) AS color,a.state,
        count(*) OVER () AS tag_count
      FROM mail_annotations a JOIN mail_tags t ON t.account_id=a.account_id AND t.id=a.tag_id
      WHERE ${condition} AND a.account_id=m.account_id AND a.identity=m.identity AND a.state!='rejected'
      ORDER BY name,id LIMIT 2
    ) labels
  ) badge ON true`
}

export async function groupedMailQuery(input: z.infer<typeof groupedMailSchema>) {
  const cursor = readCursor(input.cursor, groupCursorSchema)
  const ceiling = mailCeiling(cursor?.ceiling)
  const { sql, params } = await listFilters(input)
  const window = groupDayWindow(cursor)
  // The initial query and its ceiling see the same statement snapshot.
  const scope = cursor ? `${visibleMail} AND m.id<=?::bigint${sql}` : `${visibleMail}${sql}`
  const scopeParams = cursor ? [cursor.ceiling, ...params] : params
  const probe = cursor?.position
    ? ''
    : `probe AS (
    SELECT m.date FROM messages m WHERE ${scope}${window.upper}
    ORDER BY m.date DESC,m.id DESC LIMIT ${rowLimit + 1}
  ),`
  const bundle = input.tagId ? 'NULL::bigint' : 'winner.id'
  const tags = input.tagId
    ? ''
    : 'enabled_tags AS MATERIALIZED (SELECT account_id,id,priority,bundle FROM mail_tags WHERE bundle=1),'
  return {
    cursor,
    sql: `WITH ${heldArrivalsCte}, ceiling AS MATERIALIZED (${ceiling.sql}),
    ${probe} cutoff AS MATERIALIZED (${window.cutoff}),
    ${tags}
    ranked AS (
      SELECT m.account_id,m.id,m.date,${localDay('m.date')} AS day,${bundle} AS bundle_id,
        count(*) OVER members AS total,
        count(*) FILTER (WHERE NOT m.is_read) OVER members AS bundle_unread,
        bool_or(m.is_flagged) OVER members AS bundle_starred,
        row_number() OVER (members ORDER BY m.date DESC,m.id DESC) AS position,
        count(*) OVER local_day AS day_total,
        count(*) FILTER (WHERE NOT m.is_read) OVER local_day AS day_unread
      FROM messages m ${input.tagId ? '' : winnerJoin('enabled_tags')}
      WHERE m.date>=(SELECT earliest FROM cutoff) AND ${scope}${window.upper}
      WINDOW local_day AS (PARTITION BY ${localDay('m.date')}),
        members AS (PARTITION BY ${localDay('m.date')},${bundle},CASE WHEN ${bundle} IS NULL THEN m.id END)
    ), page AS MATERIALIZED (
      SELECT r.* FROM ranked r WHERE r.position=1
      ${cursor?.position ? 'AND (r.date,r.id)<(?::timestamptz,?::bigint)' : ''}
      ORDER BY r.date DESC,r.id DESC LIMIT ${rowLimit + 1}
    ), older AS (
      SELECT (SELECT m.id FROM messages m WHERE m.date<(SELECT earliest FROM cutoff) AND ${scope}
        ORDER BY m.date DESC,m.id DESC LIMIT 1) IS NOT NULL AS more
    )
    SELECT ${displayColumns},${messageColumns},${cursorDate} AS cursor_date,
      p.day::text AS day,p.total,p.bundle_unread,p.bundle_starred,p.day_total,p.day_unread,p.bundle_id,
      left(t.name::text,40) AS bundle_name,left(t.color,24) AS bundle_color,
      ceiling.max_id AS ceiling,${localDay('cutoff.earliest')}::text AS earliest_day,older.more
    FROM ceiling CROSS JOIN cutoff CROSS JOIN older
    LEFT JOIN page p ON true LEFT JOIN messages m ON m.account_id=p.account_id AND m.id=p.id
    LEFT JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
    LEFT JOIN mail_tags t ON t.account_id=p.account_id AND t.id=p.bundle_id
    ${cardTags('(p.bundle_id IS NULL OR p.total=1)')}
    ORDER BY p.date DESC,p.id DESC`,
    params: [
      arrivalHoldCutoff(),
      ...ceiling.params,
      ...(cursor?.position ? [] : [...scopeParams, ...window.upperParams]),
      ...window.cutoffParams,
      ...scopeParams,
      ...window.upperParams,
      ...(cursor?.position ? [cursor.position.date, cursor.position.id] : []),
      ...scopeParams,
    ],
  }
}

type CardTag = { id: number; name: string; color: TagColor; state: 'accepted' | 'suggested' }
type DisplayRow = {
  id: number
  mailAccountId: number
  date: string
  sender: string
  subject: string
}
type CardRow = DisplayRow & {
  cursor_date: string
  snippet: string
  unread: boolean
  starred: boolean
  hasAttachments: boolean
  tags: string | null
  tag_count: number
}
type GroupRow = CardRow & {
  day: string
  total: number
  bundle_unread: number
  bundle_starred: boolean
  day_total: number
  day_unread: number
  bundle_id: number | null
  bundle_name: string | null
  bundle_color: TagColor | null
}
type GroupMeta = { ceiling: number; earliest_day: string | null; more: boolean }

function newestMember(
  { id, mailAccountId, date, sender, subject }: DisplayRow,
  highlight: MailHighlight | null,
) {
  return { id, mailAccountId, date, sender, subject, highlight }
}
function cardMessage(row: CardRow, highlight: MailHighlight | null) {
  return {
    ...newestMember(row, highlight),
    snippet: row.snippet,
    unread: row.unread,
    starred: row.starred,
    hasAttachments: row.hasAttachments,
    tags: JSON.parse(row.tags ?? '[]') as CardTag[],
    tagCount: row.tag_count,
  }
}
export type GroupedMailMessage = ReturnType<typeof cardMessage>

// A winning tag with one member on this day and filter shows as that message's own row.
function groupedRow(row: GroupRow, highlight: MailHighlight | null) {
  if (row.bundle_id === null || row.total === 1) {
    return { kind: 'message' as const, message: cardMessage(row, highlight) }
  }
  return {
    kind: 'bundle' as const,
    tag: { id: row.bundle_id, name: row.bundle_name!, color: row.bundle_color! },
    newest: newestMember(row, highlight),
    total: row.total,
    unread: row.bundle_unread,
    starred: row.bundle_starred,
  }
}

function afterDay(meta: GroupMeta) {
  return meta.more && meta.earliest_day
    ? writeCursor({ ceiling: meta.ceiling, day: meta.earliest_day })
    : null
}

function groupedPage(
  rows: GroupRow[],
  size: number,
  meta: GroupMeta,
  highlights: Map<number, MailHighlight>,
  cursor?: GroupCursor,
) {
  const days: {
    day: string
    continued: boolean
    total: number
    unread: number
    rows: ReturnType<typeof groupedRow>[]
  }[] = []
  for (const row of rows.slice(0, size)) {
    if (days.at(-1)?.day !== row.day) {
      days.push({
        day: row.day,
        continued: !!cursor?.position && cursor.day === row.day,
        total: row.day_total,
        unread: row.day_unread,
        rows: [],
      })
    }
    days.at(-1)!.rows.push(groupedRow(row, highlights.get(row.id) ?? null))
  }
  const last = rows[size - 1]
  const extra = rows[size]
  const nextCursor =
    last && extra
      ? writeCursor({
          ceiling: meta.ceiling,
          day: last.day,
          position: extra.day === last.day ? { date: last.cursor_date, id: last.id } : undefined,
        })
      : afterDay(meta)
  return { days, nextCursor }
}

function boundedPage<T, Page>(rows: T[], build: (size: number) => Page) {
  let size = Math.min(rowLimit, rows.length)
  let page = build(size)
  // SQL caps the individual preview strings. Charge their exact wire size for unusual Unicode or escaping.
  while (size > 1 && Buffer.byteLength(JSON.stringify(page)) > byteLimit) {
    size--
    page = build(size)
  }
  return page
}

export async function listGroupedMail(
  input: z.infer<typeof groupedMailSchema>,
): Promise<ReturnType<typeof groupedPage>> {
  const query = await groupedMailQuery(input)
  const rows = await db()
    .prepare(query.sql)
    .all<(GroupRow & GroupMeta) | (GroupMeta & { id: null })>(...query.params)
  const meta = rows[0]!
  const visible = rows.filter(row => row.id !== null)
  if (!visible.length && query.cursor?.position && meta.more) {
    return await listGroupedMail({ ...input, cursor: afterDay(meta)! })
  }
  const highlights = await mailCardHighlights(visible.slice(0, rowLimit).map(row => row.id))
  return boundedPage(visible, size => groupedPage(visible, size, meta, highlights, query.cursor))
}

export async function listBundleMembers(input: z.infer<typeof bundleMembersSchema>) {
  const cursor = readCursor(input.cursor, memberCursorSchema)
  const ceiling = mailCeiling(cursor?.ceiling)
  const { sql, params } = await listFilters(input)
  const rows = await db()
    .prepare(
      `WITH ${heldArrivalsCte}, ceiling AS MATERIALIZED (${ceiling.sql}), page AS MATERIALIZED (
      SELECT m.account_id,m.id,m.date FROM messages m ${winningBundleJoin}
      WHERE ${visibleMail} AND ${dayBounds('?')}${sql} AND winner.id=? AND m.id<=(SELECT max_id FROM ceiling)
      ${cursor ? 'AND (m.date,m.id)<(?::timestamptz,?::bigint)' : ''}
      ORDER BY m.date DESC,m.id DESC LIMIT ${rowLimit + 1}
    )
    SELECT ${displayColumns},${messageColumns},${cursorDate} AS cursor_date,ceiling.max_id AS ceiling
    FROM page p CROSS JOIN ceiling JOIN messages m ON m.account_id=p.account_id AND m.id=p.id
    JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
    ${cardTags()}
    ORDER BY m.date DESC,m.id DESC`,
    )
    .all<CardRow & { ceiling: number }>(
      arrivalHoldCutoff(),
      ...ceiling.params,
      input.day,
      input.day,
      ...params,
      input.bundleTagId,
      ...(cursor ? [cursor.position.date, cursor.position.id] : []),
    )
  const highlights = await mailCardHighlights(rows.slice(0, rowLimit).map(row => row.id))
  return boundedPage(rows, size => {
    const last = rows[size - 1]
    return {
      messages: rows.slice(0, size).map(row => cardMessage(row, highlights.get(row.id) ?? null)),
      nextCursor:
        last && rows[size]
          ? writeCursor({
              ceiling: last.ceiling,
              position: { date: last.cursor_date, id: last.id },
            })
          : null,
    }
  })
}
