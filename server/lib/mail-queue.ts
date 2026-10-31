import { db } from './db'
import { rolePaths } from './mail-collections'
import { identitySQL } from './mail-identity'
import type { MailQueue, MailQueuePage, MailQueueItem } from '../../shared/mail-queue'
function queueSource(queue: MailQueue, paths = rolePaths(queue), tagId?: number) {
  const remote = paths.length ? `b.path IN (${paths.map(() => '?').join(',')})` : '0'
  const states = queue === 'drafts' ? "'draft'" : "'queued','sending','uncertain','sent-unfiled'"
  return {
    sql: `SELECT 'draft:'||d.id AS id,'draft' AS kind,d.id AS draftId,NULL AS mailId,d.state,d.error,d.warning,
 coalesce(json_extract(d.data,'$.subject'),'') AS subject,json_extract(d.data,'$.to') AS recipients,
 substr(json_extract(d.data,'$.text'),1,400) AS snippet,d.updated_at AS sortAt,NULL AS date,NULL AS flags,NULL AS attachments
 FROM mail_drafts d WHERE d.state IN (${states})${tagId ? ' AND 0' : ''}
 UNION ALL SELECT 'mail:'||m.id,'message',NULL,m.id,'server',NULL,NULL,m.subject,m.recipients,m.snippet,
 coalesce(CAST(strftime('%s',m.date) AS INTEGER)*1000,0),m.date,m.flags,m.attachments
 FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id WHERE ${remote}
 ${tagId ? `AND EXISTS(SELECT 1 FROM mail_annotations a WHERE a.identity=${identitySQL()} AND a.tag_id=? AND a.state='accepted')` : ''}
 AND NOT EXISTS(SELECT 1 FROM mail_drafts d WHERE d.message_id=m.message_id OR (d.remote_folder=b.path AND d.remote_uid=m.uid AND d.remote_validity=b.uid_validity))`,
    params: [...paths, ...(tagId ? [tagId] : [])],
  }
}
export function queueCount(queue: MailQueue, paths?: string[]) {
  const source = queueSource(queue, paths)
  return (
    db()
      .prepare(`SELECT count(*) AS n FROM (${source.sql})`)
      .get(...source.params) as { n: number }
  ).n
}
export function mailQueue(
  queue: MailQueue,
  offset = 0,
  limit = 50,
  query = '',
  tagId?: number,
): MailQueuePage {
  const source = queueSource(queue, undefined, tagId)
  const term = '%' + query.replace(/[\\%_]/g, '\\$&') + '%'
  const filter = query
    ? " WHERE (subject LIKE ? ESCAPE '\\' OR recipients LIKE ? ESCAPE '\\' OR snippet LIKE ? ESCAPE '\\')"
    : ''
  const params = [...source.params, ...(query ? [term, term, term] : [])]
  const from = `FROM (${source.sql})${filter}`
  const total = (
    db()
      .prepare(`SELECT count(*) AS n ${from}`)
      .get(...params) as { n: number }
  ).n
  const rows = db()
    .prepare(`SELECT * ${from} ORDER BY sortAt DESC,id LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as {
    id: string
    kind: 'draft' | 'message'
    draftId: string | null
    mailId: number | null
    state: string
    error: string | null
    warning: string | null
    subject: string
    recipients: string
    snippet: string
    sortAt: number
    date: string | null
    flags: string | null
    attachments: string | null
  }[]
  const messages: MailQueueItem[] = rows.map(row => {
    const recipients =
      row.kind === 'draft'
        ? (JSON.parse(row.recipients || '[]') as string[]).join(', ')
        : row.recipients || ''
    const attachments =
      row.kind === 'draft'
        ? (db()
            .prepare(
              `SELECT a.filename,a.size,a.content_type AS contentType FROM mail_draft_attachments a JOIN mail_drafts d ON d.id=a.draft_id JOIN json_each(d.data,'$.attachmentIds') f ON f.value=a.id WHERE d.id=?`,
            )
            .all(row.draftId!) as MailQueueItem['attachments'])
        : JSON.parse(row.attachments || '[]')
    return {
      ...row,
      recipients,
      sender: recipients ? `To: ${recipients}` : 'No recipients',
      date: row.date || new Date(row.sortAt).toISOString(),
      snippet: row.snippet || '',
      flags: row.flags ? JSON.parse(row.flags) : ['\\Seen'],
      tags: [],
      serverKeywords: [],
      attachments,
    }
  })
  return { messages, total, nextOffset: offset + limit < total ? offset + limit : null }
}
