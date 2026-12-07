import { simpleParser } from 'mailparser'
import { createError } from 'h3'
import { db } from './db'
import { imapClient } from './mail'
import { mailLocation, verifyMailbox } from './mail-actions'
import { inMessageScope } from './mail-accounts'

/** Shared read-only MIME fetch for rendering, inspection, attachments and MCP, from the message's own account. */
export async function mailSource(id: number, byteLimit?: number) {
  return await inMessageScope(id, async () => await fetchSource(id, byteLimit))
}
async function fetchSource(id: number, byteLimit?: number) {
  const row = await mailLocation(id)
  const metadata = await db().prepare('SELECT size FROM messages WHERE id=?').one<{ size: number }>(id)
  const maxBytes = byteLimit ?? 50 * 1024 * 1024
  const tooLarge = () =>
    createError({
      statusCode: 413,
      message: `This message exceeds the ${maxBytes / 1024 / 1024} MB inspection limit.`,
    })
  if (metadata.size > maxBytes) {
    throw tooLarge()
  }
  const client = await imapClient()
  const timer = setTimeout(() => client.close(), 25000)
  timer.unref()
  try {
    await client.connect()
    const lock = await client.getMailboxLock(row.path, { readOnly: true })
    try {
      verifyMailbox(client, row)
      const source = byteLimit === undefined ? true : { start: 0, maxLength: maxBytes + 1 }
      const item = await client.fetchOne(row.uid, { source }, { uid: true })
      if (!item || !item.source) {
        throw createError({ statusCode: 404, message: 'Original message is no longer available.' })
      }
      if (item.source.length > maxBytes) {
        throw tooLarge()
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

export async function fetchAttachment(id: number, index: number) {
  const parsed = await simpleParser(await mailSource(id), { skipTextToHtml: true, skipImageLinks: true })
  const attachment = parsed.attachments[index]
  if (!attachment) throw createError({ statusCode: 404, message: 'Attachment not found.' })
  return attachment
}
