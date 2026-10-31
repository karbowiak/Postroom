import { recoverMovedMail } from './mail-recovery'
import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import { randomUUID } from 'node:crypto'
import { publishEvent } from './events'
import { arrivalBaseline, advanceArrivalBaseline, observeMailArrival } from './mail-arrivals'
import { db, hash, safeError, transaction, withLease } from './db'
import { indexChunks } from './queue'
import { aiSettings, enqueueClassification } from './ai'
import { credentials, instanceConnections } from './accounts'
import { cacheParsedMail } from './mail-render/cache'
import { reconcileRemoteLabels } from './mail-keywords'
import { serverLookup, assertServerHost } from './outbound-servers'
import type { MailCredentials } from './accounts'

export function imapClient(user?: string, password?: string, live = false) {
  const saved = user ? { ...instanceConnections().mail, user, password: password || '' } : credentials().mail
  return mailClient(saved, live)
}
export function mailClient(saved: MailCredentials, live = false) {
  assertServerHost(saved.host)
  const client = new ImapFlow({
    host: saved.host,
    port: saved.port,
    secure: saved.security !== 'starttls',
    doSTARTTLS: saved.security === 'starttls' ? true : undefined,
    tls: { lookup: serverLookup, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    auth: { user: saved.user, pass: saved.password },
    logger: false,
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 120_000,
    disableAutoIdle: !live,
    maxIdleTime: 240_000,
  })
  client.on('error', () => {
    /* connection operations report errors to the caller */
  })
  return client
}

export async function verifyMailLogin(
  email: string,
  password: string,
  server?: Omit<MailCredentials, 'user' | 'password'>,
) {
  if (!email || !password) return false
  const client = server ? mailClient({ ...server, user: email, password }) : imapClient(email, password)
  try {
    await client.connect()
    return true
  } finally {
    await client.logout().catch(() => client.close())
  }
}

function addresses(value: any): string {
  if (!value) return ''
  return (Array.isArray(value) ? value : [value]).map(item => item.text || '').join(', ')
}

type MailboxRow = { id: number; uid_validity: string; last_uid: number }
function dateValue(header: unknown, internal: unknown) {
  for (const value of [header, internal]) {
    if (value) {
      const date = new Date(value as string)
      if (Number.isFinite(+date)) return date.toISOString()
    }
  }
  return new Date().toISOString()
}
export async function syncMailbox(client: ImapFlow, path: string) {
  return withLease(`sync:folder:${hash(path)}`, async () => {
    let local = db().prepare('SELECT id,uid_validity,last_uid FROM mailboxes WHERE path=?').get(path) as
      MailboxRow | undefined
    if (!local) throw new Error('Mailbox has not been discovered')
    const lock = await client.getMailboxLock(path, { readOnly: true })
    let processed = 0
    let removed = 0
    let flagsUpdated = 0
    try {
      const remote = client.mailbox
      if (!remote) throw new Error('Mailbox could not be opened')
      const validity = remote.uidValidity.toString()
      if (local.uid_validity !== validity) {
        transaction(() => {
          db().prepare('DELETE FROM messages WHERE mailbox_id=?').run(local!.id)
          db().prepare('UPDATE mailboxes SET uid_validity=?,last_uid=0 WHERE id=?').run(validity, local!.id)
        })
        local = { ...local, uid_validity: validity, last_uid: 0 }
      }
      db().prepare('UPDATE mailboxes SET remote_count=? WHERE id=?').run(remote.exists, local.id)
      const uids = remote.exists ? (await client.search({ all: true }, { uid: true })) || [] : []
      const baseline = arrivalBaseline(local.id, validity, uids)
      const remoteSet = new Set(uids)
      const cached = db().prepare('SELECT id,uid,flags FROM messages WHERE mailbox_id=?').all(local.id) as {
        id: number
        uid: number
        flags: string
      }[]
      transaction(() => {
        for (const row of cached) {
          if (!remoteSet.has(row.uid)) {
            if (
              db()
                .prepare(
                  "SELECT 1 FROM mail_actions a,json_each(a.payload,'$.messageIds') j WHERE a.state IN ('running','uncertain') AND a.kind IN ('move','archive','trash','junk','not-junk') AND a.created_at>? AND j.value=?",
                )
                .get(Date.now() - 86400_000, row.id)
            ) {
              continue
            }
            db().prepare('DELETE FROM messages WHERE id=?').run(row.id)
            removed++
          }
        }
      })
      const cachedSet = new Set(cached.map(row => row.uid))
      const missing = uids.filter(uid => !cachedSet.has(uid)).sort((a, b) => b - a)
      for (let offset = 0; offset < missing.length; offset += 30) {
        const ids: number[] = []
        for await (const item of client.fetch(
          missing.slice(offset, offset + 30),
          { source: true, flags: true, internalDate: true, size: true },
          { uid: true },
        )) {
          if (!item.source) throw new Error(`No message source for UID ${item.uid}`)
          const parsed = await simpleParser(item.source, { skipTextToHtml: true, skipImageLinks: true })
          const text = parsed.text || ''
          const subject = parsed.subject || '(No subject)'
          const sender = addresses(parsed.from)
          const recipients = [addresses(parsed.to), addresses(parsed.cc)].filter(Boolean).join(', ')
          const attachments = parsed.attachments.map((file, index) => ({
            index,
            filename: file.filename || 'attachment',
            contentType: file.contentType,
            size: file.size,
          }))
          let messageId = 0
          transaction(() => {
            const recovered = recoverMovedMail(
              path,
              local!.id,
              item.uid,
              parsed.messageId || null,
              hash(`${subject}\n${sender}\n${recipients}\n${text}`),
              [...(item.flags || [])],
            )
            const row = recovered
              ? { id: recovered }
              : (db()
                  .prepare(
                    `INSERT INTO messages(mailbox_id,uid,message_id,subject,sender,recipients,date,text,snippet,flags,attachments,content_hash,size,indexed_at)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(mailbox_id,uid) DO UPDATE SET flags=excluded.flags RETURNING id`,
                  )
                  .get(
                    local!.id,
                    item.uid,
                    parsed.messageId || null,
                    subject,
                    sender,
                    recipients,
                    dateValue(parsed.date, item.internalDate),
                    text,
                    text.replace(/\s+/g, ' ').slice(0, 240),
                    JSON.stringify([...(item.flags || [])].sort()),
                    JSON.stringify(attachments),
                    hash(`${subject}\n${sender}\n${recipients}\n${text}`),
                    item.size || item.source!.length,
                    new Date().toISOString(),
                  ) as { id: number })
            if (!recovered) {
              indexChunks(row.id, `Subject: ${subject}\nFrom: ${sender}\nTo: ${recipients}\n\n${text}`)
            }
            if (!recovered && aiSettings().enabled) enqueueClassification([row.id])
            ids.push(row.id)
            messageId = row.id
            observeMailArrival({
              mailboxId: local!.id,
              folder: path,
              validity,
              uid: item.uid,
              baseline,
              id: row.id,
              messageId: parsed.messageId || null,
              contentHash: hash(`${subject}\n${sender}\n${recipients}\n${text}`),
              flags: [...(item.flags || [])],
              recovered: !!recovered,
            })
            db().prepare('UPDATE mailboxes SET last_uid=MAX(last_uid,?) WHERE id=?').run(item.uid, local!.id)
          })
          // MIME HTML/inline parts are a separate cache; MCP and embeddings keep
          // using the plain-text representation and existing annotation identity.
          await cacheParsedMail(messageId, parsed).catch(() => {})
          processed++
        }
        if (ids.length) publishEvent('mail', { folder: path, kind: 'indexed', ids })
      }
      const knownFlags = new Map(cached.map(row => [row.uid, row.flags]))
      if (uids.length) {
        for await (const item of client.fetch('1:*', { uid: true, flags: true })) {
          const flags = JSON.stringify([...(item.flags || [])].sort())
          const messageRow = db()
            .prepare('SELECT id FROM messages WHERE mailbox_id=? AND uid=?')
            .get(local.id, item.uid) as { id: number } | null
          if (messageRow) reconcileRemoteLabels(messageRow.id, [...(item.flags || [])])
          if (knownFlags.get(item.uid) !== flags) {
            db()
              .prepare('UPDATE messages SET flags=? WHERE mailbox_id=? AND uid=?')
              .run(flags, local.id, item.uid)
            flagsUpdated++
          }
        }
      }
      db()
        .prepare('UPDATE mailboxes SET synced_at=?,error=NULL WHERE id=?')
        .run(new Date().toISOString(), local.id)
      advanceArrivalBaseline(local.id, validity, uids)
      if (removed || flagsUpdated) {
        publishEvent('mail', { folder: path, kind: 'reconciled', removed, flagsUpdated })
      }
      return { processed, removed, flagsUpdated }
    } finally {
      lock.release()
    }
  })
}
export async function syncMail(onlyFolders?: string[]) {
  const saved = credentials().mail
  if (!saved.host || !saved.user || !saved.password) return { configured: false }
  return withLease(onlyFolders ? `sync:target:${hash(onlyFolders.join('\n'))}` : 'sync:mail', async () => {
    const runId = randomUUID()
    const client = imapClient()
    let processed = 0
    let failures = 0
    let skipped = false
    db()
      .prepare("INSERT INTO sync_runs(id,source,status,started_at) VALUES(?,'mail','running',?)")
      .run(runId, new Date().toISOString())
    publishEvent('sync', { source: 'mail', state: 'running' })
    try {
      await client.connect()
      const all = await client.list()
      for (const folder of all) {
        const selectable = !folder.flags.has('\\Noselect')
        const remote =
          !onlyFolders && selectable ? await client.status(folder.path, { messages: true }) : false
        db()
          .prepare(
            `INSERT INTO mailboxes(path,name,delimiter,selectable,special_use,remote_count) VALUES(?,?,?,?,?,?)
          ON CONFLICT(path) DO UPDATE SET name=excluded.name,delimiter=excluded.delimiter,selectable=excluded.selectable,special_use=excluded.special_use`,
          )
          .run(
            folder.path,
            folder.name,
            folder.delimiter || '/',
            Number(selectable),
            folder.specialUse || null,
            remote ? remote.messages || 0 : 0,
          )
        if (remote) {
          db()
            .prepare('UPDATE mailboxes SET remote_count=? WHERE path=?')
            .run(remote.messages || 0, folder.path)
        }
      }
      const paths = new Set(all.map(folder => folder.path))
      for (const row of db().prepare('SELECT id,path FROM mailboxes').all() as {
        id: number
        path: string
      }[]) {
        if (!paths.has(row.path)) db().prepare('DELETE FROM mailboxes WHERE id=?').run(row.id)
      }
      const folders = all
        .filter(
          folder => !folder.flags.has('\\Noselect') && (!onlyFolders || onlyFolders.includes(folder.path)),
        )
        .sort((a, b) => Number(b.path.toLowerCase() === 'inbox') - Number(a.path.toLowerCase() === 'inbox'))
      for (const folder of folders) {
        db().prepare('UPDATE sync_runs SET detail=? WHERE id=?').run(folder.path, runId)
        try {
          const result = await syncMailbox(client, folder.path)
          if ('skipped' in result) skipped = true
          else processed += result.processed
        } catch (error) {
          failures++
          db().prepare('UPDATE mailboxes SET error=? WHERE path=?').run(safeError(error), folder.path)
          if (!client.usable) throw error
        }
        db().prepare('UPDATE sync_runs SET processed=? WHERE id=?').run(processed, runId)
      }
      db()
        .prepare('UPDATE sync_runs SET status=?,finished_at=?,detail=NULL,error=? WHERE id=?')
        .run(
          failures ? 'partial' : 'success',
          new Date().toISOString(),
          failures ? `${failures} mailbox(es) failed` : null,
          runId,
        )
      publishEvent('sync', { source: 'mail', state: failures ? 'partial' : 'success', processed })
      return { processed, failures, skipped }
    } catch (error) {
      db()
        .prepare("UPDATE sync_runs SET status='error',finished_at=?,error=? WHERE id=?")
        .run(new Date().toISOString(), safeError(error), runId)
      publishEvent('sync', { source: 'mail', state: 'error' })
      return { processed, error: safeError(error) }
    } finally {
      await client.logout().catch(() => client.close())
    }
  })
}

export async function fetchAttachment(messageId: number, index: number) {
  const message = db()
    .prepare(
      'SELECT m.uid,b.path,b.uid_validity FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id WHERE m.id=?',
    )
    .get(messageId) as { uid: number; path: string; uid_validity: string } | undefined
  if (!message) throw new Error('Message not found')
  const client = imapClient()
  try {
    await client.connect()
    const lock = await client.getMailboxLock(message.path, { readOnly: true })
    try {
      if (!client.mailbox || client.mailbox.uidValidity.toString() !== message.uid_validity) {
        throw new Error('Mailbox changed; synchronize first')
      }
      const item = await client.fetchOne(message.uid, { source: true }, { uid: true })
      if (!item || !item.source) throw new Error('Message is no longer on the server')
      const parsed = await simpleParser(item.source)
      const attachment = parsed.attachments[index]
      if (!attachment) throw new Error('Attachment not found')
      return attachment
    } finally {
      lock.release()
    }
  } finally {
    await client.logout().catch(() => client.close())
  }
}
