import { z } from 'zod'
import { db } from './db'
import { roleMailboxIds } from './mail-collections'
import { decodeRows, filters, mailSummaryColumns, type MailRow } from './search'

// Keep in sync with the workspace display zone.
export const mailDayZone = 'Europe/Copenhagen'
const localDay = `(m.date AT TIME ZONE '${mailDayZone}')::date`
const midnight = (day: string) => `(${day}::timestamp AT TIME ZONE '${mailDayZone}')`
export const mailDay = z.iso.date()

const queryBoolean = z
  .enum(['true', 'false'])
  .transform(value => value === 'true')
  .optional()
const queryId = z.coerce.number().int().positive()
export const groupedMailFilter = {
  mailAccountId: queryId.optional(),
  unread: queryBoolean,
  flagged: queryBoolean,
  hasAttachments: queryBoolean,
  tagId: queryId.optional(),
}
const listScope = {
  ...groupedMailFilter,
  folder: z.string().min(1).max(512).optional(),
  collection: z.enum(['sent', 'junk', 'trash', 'archive']).optional(),
}
export const groupedMailSchema = z
  .object({
    ...listScope,
    beforeDay: mailDay.optional(),
  })
  .strict()
  .refine(value => !value.folder || !value.collection, 'Choose a folder or a collection.')
export const bundleMembersSchema = z
  .object({
    ...listScope,
    day: mailDay,
    bundleTagId: queryId,
    beforeId: queryId.optional(),
    beforeDate: z.iso.datetime().optional(),
  })
  .strict()
  .refine(value => !value.folder || !value.collection, 'Choose a folder or a collection.')
  .refine(value => !value.tagId, 'Tag filters have no bundles.')
  .refine(value => !!value.beforeId === !!value.beforeDate, 'Supply both member cursor fields.')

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
export const winningBundleJoin = `LEFT JOIN LATERAL (
  SELECT t.id FROM mail_annotations a JOIN mail_tags t
    ON t.account_id=a.account_id AND t.id=a.tag_id
  WHERE a.account_id=m.account_id AND a.identity=m.identity AND a.state='accepted' AND t.bundle=1
  ORDER BY t.priority DESC,t.id LIMIT 1
) winner ON true`

export async function groupedMailQuery(input: z.infer<typeof groupedMailSchema>) {
  const { sql, params } = await listFilters(input)
  const upper = input.beforeDay ? ` AND m.date<${midnight('?::date')}` : ''
  const scopedParams = input.beforeDay ? [...params, input.beforeDay] : params
  const bundle = input.tagId ? 'NULL::bigint' : 'winner.id'
  return {
    sql: `WITH cutoff AS MATERIALIZED (
      SELECT ${midnight(`(min(date) AT TIME ZONE '${mailDayZone}')::date`)} AS earliest
      FROM (SELECT m.date FROM messages m WHERE true${sql}${upper}
        ORDER BY m.date DESC,m.id DESC LIMIT 50) probe
    ), ranked AS (
      SELECT m.account_id,m.id,${localDay} AS day,${bundle} AS bundle_id,
        count(*) OVER members AS total,
        count(*) FILTER (WHERE NOT m.is_read) OVER members AS unread,
        bool_or(m.is_flagged) OVER members AS starred,
        row_number() OVER (members ORDER BY m.date DESC,m.id DESC) AS position
      FROM messages m ${input.tagId ? '' : winningBundleJoin}
      WHERE m.date>=(SELECT earliest FROM cutoff)${sql}${upper}
      WINDOW members AS (PARTITION BY ${localDay},${bundle},CASE WHEN ${bundle} IS NULL THEN m.id END)
    )
    SELECT ${mailSummaryColumns},r.day::text AS day,r.total,r.unread,r.starred,
      r.bundle_id,t.name AS bundle_name,t.color AS bundle_color,
      (SELECT m.id FROM messages m WHERE m.date<(SELECT earliest FROM cutoff)${sql}
        ORDER BY m.date DESC,m.id DESC LIMIT 1) IS NOT NULL AS more
    FROM ranked r JOIN messages m USING (account_id,id)
    JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
    LEFT JOIN mail_tags t ON t.account_id=r.account_id AND t.id=r.bundle_id
    WHERE r.position=1 ORDER BY m.date DESC,m.id DESC`,
    params: [...scopedParams, ...scopedParams, ...params],
  }
}

type GroupRow = MailRow & {
  day: string
  total: number
  unread: number
  starred: boolean
  bundle_id: number | null
  bundle_name: string | null
  bundle_color: string | null
  more: boolean
}

export async function listGroupedMail(input: z.infer<typeof groupedMailSchema>) {
  const query = await groupedMailQuery(input)
  const rows = await db()
    .prepare(query.sql)
    .all<GroupRow>(...query.params)
  const messages = await decodeRows(
    rows.map(
      ({
        day: _day,
        total: _total,
        unread: _unread,
        starred: _starred,
        bundle_id: _id,
        bundle_name: _name,
        bundle_color: _color,
        more: _more,
        ...message
      }) => message,
    ),
  )
  const list = rows.map((row, index) => {
    const message = messages[index]!
    return row.bundle_id === null
      ? { kind: 'message' as const, message }
      : {
          kind: 'bundle' as const,
          tag: { id: row.bundle_id, name: row.bundle_name!, color: row.bundle_color! },
          newest: message,
          total: row.total,
          unread: row.unread,
          starred: row.starred,
        }
  })
  const days: { day: string; rows: typeof list }[] = []
  for (const [index, row] of rows.entries()) {
    if (days.at(-1)?.day !== row.day) days.push({ day: row.day, rows: [] })
    days.at(-1)!.rows.push(list[index]!)
  }
  return { days, nextBeforeDay: rows[0]?.more ? days.at(-1)!.day : null }
}

export async function listBundleMembers(input: z.infer<typeof bundleMembersSchema>) {
  const { sql, params } = await listFilters(input)
  const cursor = input.beforeDate && input.beforeId ? [input.beforeDate, input.beforeId] : []
  const rows = await db()
    .prepare(
      `SELECT ${mailSummaryColumns},to_char(m.date AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_date
    FROM messages m JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
    ${winningBundleJoin}
    WHERE ${dayBounds('?')}${sql} AND winner.id=?
    ${cursor.length ? 'AND (m.date,m.id)<(?::timestamptz,?::bigint)' : ''}
    ORDER BY m.date DESC,m.id DESC LIMIT 51`,
    )
    .all<MailRow & { cursor_date: string }>(input.day, input.day, ...params, input.bundleTagId, ...cursor)
  const last = rows.length > 50 ? rows[49] : undefined
  return {
    messages: await decodeRows(rows.slice(0, 50).map(({ cursor_date: _cursorDate, ...message }) => message)),
    next: last ? { beforeDate: last.cursor_date, beforeId: last.id } : null,
  }
}
