import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import type { ImapFlow } from 'imapflow'
import { imapClient } from './mail'
import { db, transaction, withLease, hash, safeError } from './db'
import { publishEvent } from './events'
import { mailFolder } from './mail-preferences'
import type { MailActionChange, MailActionResult } from '../../shared/mail'

export const mailActionSchema = z
  .object({
    action: z.enum(['read', 'unread', 'flag', 'unflag', 'archive', 'trash', 'junk', 'not-junk', 'move']),
    messageIds: z.array(z.number().int().positive()).min(1).max(100),
    folder: z.string().min(1).max(512).optional(),
    requestId: z.string().uuid(),
  })
  .strict()
  .refine(v => v.action !== 'move' || !!v.folder, { message: 'Choose a destination folder.' })
export type MailActionInput = z.infer<typeof mailActionSchema>
export type CachedMailLocation = {
  id: number
  uid: number
  path: string
  uid_validity: string
  mailbox_id: number
  flags: string
}
export function mailLocation(id: number): CachedMailLocation {
  const row = db()
    .prepare(
      'SELECT m.id,m.uid,m.mailbox_id,m.flags,b.path,b.uid_validity FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id WHERE m.id=?',
    )
    .get(id) as CachedMailLocation | null
  if (!row) throw createError({ statusCode: 404, message: 'Message no longer exists; refresh the list.' })
  return row
}
export async function folderLease<T>(paths: string[], work: () => Promise<T>): Promise<T> {
  const unique = [...new Set(paths)].sort()
  async function next(index: number): Promise<T> {
    if (index === unique.length) return work()
    const result = await withLease(`sync:folder:${hash(unique[index]!)}`, () => next(index + 1))
    if (result && typeof result === 'object' && 'skipped' in result) {
      throw createError({
        statusCode: 409,
        message: 'This folder is synchronizing. Try the action again in a moment.',
      })
    }
    return result as T
  }
  return next(0)
}
export function verifyMailbox(client: ImapFlow, expected: CachedMailLocation) {
  if (!client.mailbox || client.mailbox.uidValidity.toString() !== expected.uid_validity) {
    throw createError({
      statusCode: 409,
      message: 'The mailbox changed. Synchronize before changing this message.',
    })
  }
}
function decodeAction(row: any): MailActionResult {
  return {
    id: row.id,
    state: row.state,
    changes: JSON.parse(row.changes),
    failures: JSON.parse(row.failures),
    error: row.error,
    undoneBy: row.undone_by,
  }
}
export function getMailAction(id: string) {
  const row = db().prepare('SELECT * FROM mail_actions WHERE id=?').get(id)
  if (!row) throw createError({ statusCode: 404, message: 'Action not found.' })
  return decodeAction(row)
}
export function mailActionHistory() {
  return db()
    .prepare(
      `SELECT id,kind,state,error,created_at,finished_at,undone_by,
      json_array_length(payload,'$.messageIds') AS count, json_extract(payload,'$.folder') AS folder
      FROM mail_actions ORDER BY created_at DESC LIMIT 50`,
    )
    .all()
}
export async function executeMailAction(
  raw: MailActionInput,
  makeClient: () => ImapFlow = imapClient,
  expected?: MailActionChange['after'],
): Promise<MailActionResult> {
  const input = mailActionSchema.parse(raw)
  const ids = [...new Set(input.messageIds)]
  const payload = JSON.stringify({ ...input, messageIds: ids })
  const prior = db().prepare('SELECT * FROM mail_actions WHERE request_key=?').get(input.requestId) as any
  if (prior) {
    if (prior.payload !== payload) {
      throw createError({ statusCode: 409, message: 'This request ID belongs to a different action.' })
    }
    return decodeAction(prior)
  }
  ids.forEach(mailLocation)
  const destination =
    input.action === 'move'
      ? input.folder
      : input.action === 'archive'
        ? 'archive'
        : input.action === 'trash'
          ? 'trash'
          : input.action === 'junk'
            ? 'junk'
            : input.action === 'not-junk'
              ? 'INBOX'
              : undefined
  const target =
    destination && ['archive', 'trash', 'junk'].includes(input.action)
      ? mailFolder(destination as 'archive' | 'trash' | 'junk')
      : destination
  if (target && !db().prepare('SELECT 1 FROM mailboxes WHERE path=? AND selectable=1').get(target)) {
    throw createError({ statusCode: 400, message: 'Choose an existing selectable destination.' })
  }
  const id = randomUUID()
  const changes: MailActionChange[] = []
  const failures: { id: number; error: string }[] = []
  db()
    .prepare(
      "INSERT INTO mail_actions(id,request_key,kind,state,payload,created_at) VALUES(?,?,?,'running',?,?)",
    )
    .run(id, input.requestId, input.action, payload, Date.now())
  const client = makeClient()
  let ambiguous = false
  try {
    await client.connect()
    for (const messageId of ids) {
      try {
        let remoteAttempt = false
        const current = mailLocation(messageId)
        await folderLease([current.path, ...(target ? [target] : [])], async () => {
          const row = mailLocation(messageId)
          const lock = await client.getMailboxLock(row.path, { readOnly: false })
          try {
            verifyMailbox(client, row)
            const item = await client.fetchOne(row.uid, { uid: true, flags: true }, { uid: true })
            if (!item) throw new Error('The message was removed from the server.')
            const before = { folder: row.path, flags: [...(item.flags || [])].sort() }
            const after = { ...before, flags: [...before.flags] }
            if (
              expected &&
              (before.folder !== expected.folder ||
                JSON.stringify(before.flags) !== JSON.stringify([...expected.flags].sort()))
            ) {
              throw createError({
                statusCode: 409,
                message: 'This message changed on the server since the action. Refresh before undoing it.',
              })
            }
            if (target && target !== row.path) {
              if (!client.capabilities.has('MOVE') && !client.capabilities.has('IMAP4rev2')) {
                throw new Error('This server does not support safe IMAP MOVE.')
              }
              if (!client.capabilities.has('UIDPLUS') && !client.capabilities.has('IMAP4rev2')) {
                throw new Error('This server cannot return destination UIDs for a safe move.')
              }
              const targetBox = db()
                .prepare('SELECT uid_validity FROM mailboxes WHERE path=?')
                .get(target) as { uid_validity: string }
              const remoteTarget = await client.status(target, { uidValidity: true })
              if (
                targetBox.uid_validity &&
                targetBox.uid_validity !== (remoteTarget && remoteTarget.uidValidity?.toString())
              ) {
                throw new Error('The destination folder changed. Synchronize before moving mail.')
              }
              remoteAttempt = true
              const moved = await client.messageMove(row.uid, target, { uid: true })
              const uid = moved && moved.uidMap?.get(row.uid)
              if (!moved || !uid || !moved.uidValidity) {
                throw new Error('The move result is uncertain. Synchronize before trying again.')
              }
              const box = db().prepare('SELECT id FROM mailboxes WHERE path=?').get(target) as { id: number }
              transaction(() => {
                db()
                  .prepare('UPDATE messages SET mailbox_id=?,uid=?,flags=? WHERE id=?')
                  .run(box.id, uid, JSON.stringify(before.flags), messageId)
                db()
                  .prepare(
                    'UPDATE mailboxes SET uid_validity=?,last_uid=MAX(last_uid,?),remote_count=remote_count+1 WHERE id=?',
                  )
                  .run(moved.uidValidity!.toString(), uid, box.id)
                db()
                  .prepare('UPDATE mailboxes SET remote_count=MAX(0,remote_count-1) WHERE id=?')
                  .run(row.mailbox_id)
              })
              after.folder = target
            } else if (!target) {
              const flag = ['read', 'unread'].includes(input.action) ? '\\Seen' : '\\Flagged'
              const add = ['read', 'flag'].includes(input.action)
              if (before.flags.includes(flag) !== add) {
                remoteAttempt = true
                const done = add
                  ? await client.messageFlagsAdd(row.uid, [flag], { uid: true })
                  : await client.messageFlagsRemove(row.uid, [flag], { uid: true })
                if (!done) throw new Error('The server did not accept the flag change.')
              }
              after.flags = add
                ? [...new Set([...before.flags, flag])].sort()
                : before.flags.filter(f => f !== flag)
              db()
                .prepare('UPDATE messages SET flags=? WHERE id=?')
                .run(JSON.stringify(after.flags), messageId)
            }
            changes.push({ id: messageId, before, after })
            db().prepare('UPDATE mail_actions SET changes=? WHERE id=?').run(JSON.stringify(changes), id)
            remoteAttempt = false
            publishEvent('mail', { kind: 'action', ids: [messageId], folder: after.folder })
          } catch (error) {
            if (remoteAttempt) ambiguous = true
            throw error
          } finally {
            lock.release()
          }
        })
      } catch (error) {
        failures.push({ id: messageId, error: safeError(error) })
      }
    }
  } catch (error) {
    for (const messageId of ids) {
      if (!changes.some(change => change.id === messageId) && !failures.some(f => f.id === messageId)) {
        failures.push({ id: messageId, error: safeError(error) })
      }
    }
  } finally {
    await client.logout().catch(() => client.close())
  }
  const state = ambiguous ? 'uncertain' : failures.length ? (changes.length ? 'partial' : 'failed') : 'done'
  db()
    .prepare('UPDATE mail_actions SET state=?,changes=?,failures=?,error=?,finished_at=? WHERE id=?')
    .run(state, JSON.stringify(changes), JSON.stringify(failures), failures[0]?.error || null, Date.now(), id)
  publishEvent('mail', { kind: 'action-complete', actionId: id, state })
  return getMailAction(id)
}
export async function undoMailAction(id: string, requestId: string, makeClient: () => ImapFlow = imapClient) {
  const original = getMailAction(id)
  if (original.undoneBy) return getMailAction(original.undoneBy)
  if (!original.changes.length || original.state === 'running') {
    throw createError({ statusCode: 409, message: 'This action cannot be undone yet.' })
  }
  const row = db().prepare('SELECT kind FROM mail_actions WHERE id=?').get(id) as {
    kind: MailActionInput['action']
  }
  // Verify every destination before changing any message. Avoid undoing over a newer action.
  for (const change of original.changes) {
    const current = mailLocation(change.id)
    if (
      current.path !== change.after.folder ||
      JSON.stringify(JSON.parse(current.flags).sort()) !== JSON.stringify([...change.after.flags].sort())
    ) {
      throw createError({
        statusCode: 409,
        message: 'A message changed since this action. Refresh before undoing it.',
      })
    }
  }
  const results: MailActionResult[] = []
  for (const change of original.changes) {
    if (
      change.before.folder === change.after.folder &&
      JSON.stringify(change.before.flags) === JSON.stringify(change.after.flags)
    ) {
      continue
    }
    const action =
      change.before.folder !== change.after.folder
        ? 'move'
        : row.kind === 'read'
          ? 'unread'
          : row.kind === 'unread'
            ? 'read'
            : row.kind === 'flag'
              ? 'unflag'
              : 'flag'
    results.push(
      await executeMailAction(
        {
          action,
          messageIds: [change.id],
          folder: action === 'move' ? change.before.folder : undefined,
          requestId:
            hash(`${requestId}:${change.id}`).slice(0, 8) +
            '-' +
            hash(`${requestId}:${change.id}`).slice(8, 12) +
            '-4' +
            hash(`${requestId}:${change.id}`).slice(13, 16) +
            '-a' +
            hash(`${requestId}:${change.id}`).slice(17, 20) +
            '-' +
            hash(`${requestId}:${change.id}`).slice(20, 32),
        },
        makeClient,
        change.after,
      ),
    )
  }
  const last = results.at(-1)
  if (!last) return { results: [] }
  if (results.every(result => result.state === 'done')) {
    db().prepare('UPDATE mail_actions SET undone_by=? WHERE id=?').run(last.id, id)
  }
  return { results }
}
