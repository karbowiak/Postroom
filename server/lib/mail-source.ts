import { simpleParser } from 'mailparser'
import { createError } from 'h3'
import { imapClient } from './mail'
import { mailLocation, verifyMailbox } from './mail-actions'
import { renderDocument } from './mail-render/document'
import { cacheParsedMail } from './mail-render/cache'
export async function mailSource(id: number) {
  const row = mailLocation(id)
  const client = imapClient()
  const metadata = (await import('./db')).db().prepare('SELECT size FROM messages WHERE id=?').get(id) as {
    size: number
  }
  if (metadata.size > 50 * 1024 * 1024) {
    throw createError({ statusCode: 413, message: 'This message exceeds the 50 MB inspection limit.' })
  }
  const timer = setTimeout(() => client.close(), 25_000)
  timer.unref()
  try {
    await client.connect()
    const lock = await client.getMailboxLock(row.path, { readOnly: true })
    try {
      verifyMailbox(client, row)
      const item = await client.fetchOne(row.uid, { source: true }, { uid: true })
      if (!item || !item.source) {
        throw createError({ statusCode: 404, message: 'Original message is no longer available.' })
      }
      if (item.source.length > 50 * 1024 * 1024) {
        throw createError({ statusCode: 413, message: 'This message exceeds the 50 MB inspection limit.' })
      }
      return item.source
    } finally {
      lock.release()
    }
  } finally {
    clearTimeout(timer)
    await client.logout().catch(() => client.close())
  }
}
export async function inspectMail(id: number) {
  const source = await mailSource(id)
  const parsed = await simpleParser(source, { skipTextToHtml: true, skipImageLinks: true })
  const mail = await cacheParsedMail(id, parsed)
  const safe = await renderDocument(mail, false)
  return {
    headers: parsed.headerLines.map(h => h.line).join('\r\n'),
    html: mail.html || '',
    sanitizedHtml: safe.document || '',
    text: parsed.text || '',
    messageId: parsed.messageId || null,
    attachments: parsed.attachments.map(a => ({
      filename: a.filename || 'attachment',
      contentType: a.contentType,
      size: a.size,
      cid: a.contentId || null,
      disposition: a.contentDisposition,
    })),
    externalCount: safe.externalCount,
    omittedResources: safe.failed,
  }
}
