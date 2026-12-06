import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import { z } from 'zod'
import type { ImapFlow } from 'imapflow'
import { imapClient } from './mail'
import { db, transaction, withLease, hash, safeError } from './db'
import { publishEvent } from './events'
import { mailFolder } from './mail-preferences'
import { accountForMessage, inMailAccountScope, mailboxScope } from './mail-accounts'
import { folderLeaseName } from './mail-leases'
import { transferMessage, undoTransfer, UncertainTransfer } from './mail-transfer'
import type { MailActionChange, MailActionResult } from '../../shared/mail'
import { sameMailFlags } from '../../shared/mail'
export const mailActionSchema = z
  .object({
    action: z.enum(['read', 'unread', 'flag', 'unflag', 'archive', 'trash', 'junk', 'not-junk', 'move']),
    messageIds: z.array(z.number().int().positive()).min(1).max(100),
    folder: z.string().min(1).max(512).optional(),
    /** The account whose folder (or Archive, Trash, Junk) receives the mail; other accounts' mail is copied across. */
    mailAccountId: z.number().int().positive().optional(),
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
export async function mailLocation(id: number): Promise<CachedMailLocation> {
  const row = (await db()
    .prepare(
      'SELECT m.id,m.uid,m.mailbox_id,m.flags,b.path,b.uid_validity FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id WHERE m.id=?',
    )
    .get(id)) as CachedMailLocation | null
  if (!row) throw createError({ statusCode: 404, message: 'Message no longer exists; refresh the list.' })
  return row
}
export async function folderLease<T>(paths: string[], work: () => Promise<T>): Promise<T> {
  const unique = [...new Set(paths)].sort()
  async function next(index: number): Promise<T> {
    if (index === unique.length) return await work()
    const result = await withLease(await folderLeaseName(unique[index]!), async () => await next(index + 1))
    if (result && typeof result === 'object' && 'skipped' in result) {
      throw createError({
        statusCode: 409,
        message: 'This folder is synchronizing. Try the action again in a moment.',
      })
    }
    return result as T
  }
  return await next(0)
}
export function verifyMailbox(client: ImapFlow, expected: CachedMailLocation) {
  if (!client.mailbox || client.mailbox.uidValidity.toString() !== expected.uid_validity) {
    throw createError({
      statusCode: 409,
      message: 'The mailbox changed. Synchronize before changing this message.',
    })
  }
}
type MailActionRow = {
  id: string
  state: string
  payload: string
  changes: string
  failures: string
  error: string | null
  undone_by: string | null
}
function decodeAction(row: MailActionRow): MailActionResult {
  return {
    id: row.id,
    state: row.state,
    changes: JSON.parse(row.changes),
    failures: JSON.parse(row.failures),
    error: row.error,
    undoneBy: row.undone_by,
  }
}
export async function getMailAction(id: string) {
  const row = await db().prepare('SELECT * FROM mail_actions WHERE id=?').get<MailActionRow>(id)
  if (!row) throw createError({ statusCode: 404, message: 'Action not found.' })
  return decodeAction(row)
}
export async function mailActionHistory() {
  return await db()
    .prepare(
      `SELECT id,kind,state,error,created_at,finished_at,undone_by,
      jsonb_array_length(payload->'messageIds') AS count, (payload->>'folder') AS folder
      FROM mail_actions ORDER BY created_at DESC LIMIT 50`,
    )
    .all()
}
function assertSamePayload(stored: string, requested: string) {
  if (!isDeepStrictEqual(JSON.parse(stored), JSON.parse(requested))) {
    throw createError({ statusCode: 409, message: 'This request ID belongs to a different action.' })
  }
}
/** Validate the whole selection and resolve its owners in one query, including unified mailboxes. */
async function messageGroups(ids: number[]) {
  const rows = await db()
    .prepare(
      `SELECT m.id,b.mail_account_id FROM messages m
      JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
      WHERE m.id IN (${ids.map(() => '?').join(',')})`,
    )
    .all<{ id: number; mail_account_id: number | null }>(...ids)
  if (rows.length !== ids.length) {
    throw createError({ statusCode: 404, message: 'Message no longer exists; refresh the list.' })
  }
  const owners = new Map(rows.map(row => [row.id, row.mail_account_id]))
  const groups = new Map<number | null, number[]>()
  // Keep the caller's order; it determines the sequence of changes and undo results.
  for (const id of ids) {
    const owner = owners.get(id)!
    if (!groups.has(owner)) groups.set(owner, [])
    groups.get(owner)!.push(id)
  }
  return groups
}
/** Where an action sends mail in the current account: a chosen folder, or its Archive, Trash or Junk. */
async function actionTarget(input: MailActionInput) {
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
      ? await mailFolder(destination as 'archive' | 'trash' | 'junk')
      : destination
  const scope = await mailboxScope()
  if (
    target &&
    !(await db()
      .prepare(`SELECT 1 FROM mailboxes WHERE path=? AND selectable=1 AND ${scope.sql}`)
      .get(target, ...scope.params))
  ) {
    throw createError({ statusCode: 400, message: 'Choose an existing selectable destination.' })
  }
  return target
}
export async function executeMailAction(
  raw: MailActionInput,
  makeClient: () => ImapFlow | Promise<ImapFlow> = imapClient,
  expected?: MailActionChange['after'],
): Promise<MailActionResult> {
  const input = mailActionSchema.parse(raw)
  const ids = [...new Set(input.messageIds)]
  const payload = JSON.stringify({ ...input, messageIds: ids })
  const prior = await db()
    .prepare('SELECT * FROM mail_actions WHERE request_key=?')
    .get<MailActionRow>(input.requestId)
  if (prior) {
    assertSamePayload(prior.payload, payload)
    return decodeAction(prior)
  }
  // Messages can come from several mail accounts (a unified inbox); each group uses its own account's
  // connection and its own Archive, Trash and Junk.
  const groups = await messageGroups(ids)
  // A move into another account's folder copies those messages across instead (see mail-transfer).
  const transfers = crossAccount(input, groups)
  const transferTarget = transfers.length
    ? await inMailAccountScope(input.mailAccountId, async () => await actionTarget(input))
    : undefined
  const targets = new Map<number | null, string | undefined>()
  for (const owner of groups.keys()) {
    targets.set(owner, await inMailAccountScope(owner ?? undefined, async () => await actionTarget(input)))
  }
  const id = randomUUID()
  const changes: MailActionChange[] = []
  const failures: {
    id: number
    error: string
  }[] = []
  await db()
    .prepare(
      "INSERT INTO mail_actions(id,request_key,kind,state,payload,created_at) VALUES(?,?,?,'running',?,?)",
    )
    .run(id, input.requestId, input.action, payload, Date.now())
  let ambiguous = false
  for (const [owner, groupIds] of groups) {
    await inMailAccountScope(owner ?? undefined, async () => {
      const target = targets.get(owner)
      const scope = await mailboxScope()
      const client = await makeClient()
      try {
        await client.connect()
        for (const messageId of groupIds) {
          try {
            let remoteAttempt = false
            const current = await mailLocation(messageId)
            await folderLease([current.path, ...(target ? [target] : [])], async () => {
              const row = await mailLocation(messageId)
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
                    message:
                      'This message changed on the server since the action. Refresh before undoing it.',
                  })
                }
                if (target && target !== row.path) {
                  if (!client.capabilities.has('MOVE') && !client.capabilities.has('IMAP4rev2')) {
                    throw new Error('This server does not support safe IMAP MOVE.')
                  }
                  if (!client.capabilities.has('UIDPLUS') && !client.capabilities.has('IMAP4rev2')) {
                    throw new Error('This server cannot return destination UIDs for a safe move.')
                  }
                  const targetBox = (await db()
                    .prepare(`SELECT uid_validity FROM mailboxes WHERE path=? AND ${scope.sql}`)
                    .get(target, ...scope.params)) as {
                    uid_validity: string
                  }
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
                  const box = (await db()
                    .prepare(`SELECT id FROM mailboxes WHERE path=? AND ${scope.sql}`)
                    .get(target, ...scope.params)) as {
                    id: number
                  }
                  await transaction(async () => {
                    await db()
                      .prepare('UPDATE messages SET mailbox_id=?,uid=?,flags=? WHERE id=?')
                      .run(box.id, uid, JSON.stringify(before.flags), messageId)
                    await db()
                      .prepare(
                        'UPDATE mailboxes SET uid_validity=?,last_uid=GREATEST(last_uid,?),remote_count=remote_count+1 WHERE id=?',
                      )
                      .run(moved.uidValidity!.toString(), uid, box.id)
                    await db()
                      .prepare('UPDATE mailboxes SET remote_count=GREATEST(0,remote_count-1) WHERE id=?')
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
                  await db()
                    .prepare('UPDATE messages SET flags=? WHERE id=?')
                    .run(JSON.stringify(after.flags), messageId)
                }
                changes.push({ id: messageId, before, after })
                await db()
                  .prepare('UPDATE mail_actions SET changes=? WHERE id=?')
                  .run(JSON.stringify(changes), id)
                remoteAttempt = false
                await publishEvent('mail', { kind: 'action', ids: [messageId], folder: after.folder })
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
        for (const messageId of groupIds) {
          if (!changes.some(change => change.id === messageId) && !failures.some(f => f.id === messageId)) {
            failures.push({ id: messageId, error: safeError(error) })
          }
        }
      } finally {
        await client.logout().catch(() => client.close())
      }
    })
  }
  if (transfers.length) {
    const moved = await runTransfers(
      id,
      transfers,
      { mailAccountId: input.mailAccountId!, folder: transferTarget! },
      changes,
      makeClient,
    )
    failures.push(...moved.failures)
    ambiguous ||= moved.uncertain
  }
  const state = ambiguous ? 'uncertain' : failures.length ? (changes.length ? 'partial' : 'failed') : 'done'
  await db()
    .prepare('UPDATE mail_actions SET state=?,changes=?,failures=?,error=?,finished_at=? WHERE id=?')
    .run(state, JSON.stringify(changes), JSON.stringify(failures), failures[0]?.error || null, Date.now(), id)
  await publishEvent('mail', { kind: 'action-complete', actionId: id, state })
  return await getMailAction(id)
}
/**
 * Takes the messages of other accounts out of `groups` when the destination is one account's folder
 * (a chosen one, or its Archive, Trash or Junk): they are copied across instead.
 */
function crossAccount(input: MailActionInput, groups: Map<number | null, number[]>) {
  if (!['move', 'archive', 'trash', 'junk'].includes(input.action) || !input.mailAccountId) return []
  const moving: number[] = []
  for (const [owner, messageIds] of groups) {
    if (owner === input.mailAccountId) continue
    moving.push(...messageIds)
    groups.delete(owner)
  }
  return moving
}
async function runTransfers(
  actionId: string,
  messageIds: number[],
  destination: { mailAccountId: number; folder: string },
  changes: MailActionChange[],
  makeClient: () => ImapFlow | Promise<ImapFlow>,
) {
  const failures: { id: number; error: string }[] = []
  let uncertain = false
  for (const messageId of messageIds) {
    try {
      const change = await transferMessage(messageId, destination, makeClient)
      changes.push(change)
      await db()
        .prepare('UPDATE mail_actions SET changes=? WHERE id=?')
        .run(JSON.stringify(changes), actionId)
      await publishEvent('mail', { kind: 'action', ids: [messageId], folder: change.after.folder })
    } catch (error) {
      uncertain ||= error instanceof UncertainTransfer
      failures.push({ id: messageId, error: safeError(error) })
    }
  }
  return { failures, uncertain }
}
/** A stable request ID per undone message, so retrying an undo never repeats its steps. */
function undoRequestId(requestId: string, messageId: number) {
  const digest = hash(`${requestId}:${messageId}`)
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}
/** Undoes a cross-account move, recorded as its own action like any other undo. */
async function undoTransferred(
  change: MailActionChange,
  requestKey: string,
  makeClient: () => ImapFlow | Promise<ImapFlow>,
): Promise<MailActionResult> {
  const prior = await db()
    .prepare('SELECT * FROM mail_actions WHERE request_key=?')
    .get<MailActionRow>(requestKey)
  if (prior) return decodeAction(prior)
  const id = randomUUID()
  const payload = {
    action: 'move',
    messageIds: [change.id],
    folder: change.before.folder,
    mailAccountId: change.before.mailAccountId,
    requestId: requestKey,
  }
  await db()
    .prepare(
      "INSERT INTO mail_actions(id,request_key,kind,state,payload,created_at) VALUES(?,?,'move','running',?,?)",
    )
    .run(id, requestKey, JSON.stringify(payload), Date.now())
  let outcome: { state: string; changes: MailActionChange[]; failures: { id: number; error: string }[] }
  try {
    outcome = { state: 'done', changes: [await undoTransfer(change, makeClient)], failures: [] }
  } catch (error) {
    outcome = { state: 'failed', changes: [], failures: [{ id: change.id, error: safeError(error) }] }
  }
  await db()
    .prepare('UPDATE mail_actions SET state=?,changes=?,failures=?,error=?,finished_at=? WHERE id=?')
    .run(
      outcome.state,
      JSON.stringify(outcome.changes),
      JSON.stringify(outcome.failures),
      outcome.failures[0]?.error || null,
      Date.now(),
      id,
    )
  await publishEvent('mail', { kind: 'action-complete', actionId: id, state: outcome.state })
  return await getMailAction(id)
}
/** Whether a message is still where an action left it: same folder, flags and account. */
async function stillWhereLeft(change: MailActionChange) {
  const current = await mailLocation(change.id)
  return (
    current.path === change.after.folder &&
    sameMailFlags(JSON.parse(current.flags), change.after.flags) &&
    (!change.after.mailAccountId || (await accountForMessage(change.id))?.id === change.after.mailAccountId)
  )
}
export async function undoMailAction(
  id: string,
  requestId: string,
  makeClient: () => ImapFlow | Promise<ImapFlow> = imapClient,
) {
  const original = await getMailAction(id)
  if (original.undoneBy) return await getMailAction(original.undoneBy)
  if (!original.changes.length || original.state === 'running') {
    throw createError({ statusCode: 409, message: 'This action cannot be undone yet.' })
  }
  const row = (await db().prepare('SELECT kind FROM mail_actions WHERE id=?').get(id)) as {
    kind: MailActionInput['action']
  }
  // Verify every destination before changing any message. Avoid undoing over a newer action.
  for (const change of original.changes) {
    if (!(await stillWhereLeft(change))) {
      throw createError({
        statusCode: 409,
        message: 'A message changed since this action. Refresh before undoing it.',
      })
    }
  }
  const results: MailActionResult[] = []
  for (const change of original.changes) {
    if (change.transfer) {
      results.push(await undoTransferred(change, undoRequestId(requestId, change.id), makeClient))
      continue
    }
    if (
      change.before.folder === change.after.folder &&
      sameMailFlags(change.before.flags, change.after.flags)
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
          requestId: undoRequestId(requestId, change.id),
        },
        makeClient,
        change.after,
      ),
    )
  }
  const last = results.at(-1)
  if (!last) return { results: [] }
  if (results.every(result => result.state === 'done')) {
    await db().prepare('UPDATE mail_actions SET undone_by=? WHERE id=?').run(last.id, id)
  }
  return { results }
}
