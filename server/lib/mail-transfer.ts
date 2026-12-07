import type { ImapFlow } from 'imapflow'
import { createError } from 'h3'
import { db, transaction } from './db'
import { accountForMessage, inMailAccountScope, inOtherMailAccount, mailboxScope } from './mail-accounts'
import { mailFolder } from './mail-preferences'
import { folderLease, mailLocation, verifyMailbox } from './mail-actions'
import { recordReporterImport } from './mail-render/reporter-observations'
import type { MailActionChange, MailCopy } from '../../shared/mail'

/**
 * Moving mail between accounts. IMAP cannot move across servers, so the message is uploaded to the
 * destination, and only once the destination has confirmed it does the original move into its own
 * account's Trash: at no point is there no copy, and nothing is deleted outright.
 */

type MakeClient = () => ImapFlow | Promise<ImapFlow>
/** A failure after the destination may have stored the message: retrying could duplicate it. */
export class UncertainTransfer extends Error {}

// Postroom's own tags follow the message by identity; these are the flags every server keeps.
const portableFlags = ['\\Seen', '\\Flagged', '\\Answered', '\\Draft']

async function connected<T>(makeClient: MakeClient, work: (client: ImapFlow) => Promise<T>) {
  const client = await makeClient()
  try {
    await client.connect()
    return await work(client)
  } finally {
    await client.logout().catch(() => client.close())
  }
}
function requireUidPlus(client: ImapFlow, move = false) {
  const modern = client.capabilities.has('IMAP4rev2')
  if (move && !modern && !client.capabilities.has('MOVE')) {
    throw new Error('This server does not support safe IMAP MOVE.')
  }
  if (!modern && !client.capabilities.has('UIDPLUS')) {
    throw new Error('This server cannot confirm where a message was stored.')
  }
}
/** A selectable folder of the current account, by path. */
async function localMailbox(path: string) {
  const scope = await mailboxScope()
  const box = await db()
    .prepare(`SELECT id,uid_validity FROM mailboxes WHERE path=? AND selectable=1 AND ${scope.sql}`)
    .get<{ id: number; uid_validity: string | null }>(path, ...scope.params)
  if (!box) throw createError({ statusCode: 400, message: `${path} is not a folder in this account.` })
  return box
}
/** Its account's Trash, where the original waits; it must exist before anything is copied. */
async function originalTrash() {
  const trash = await mailFolder('trash').catch(() => undefined)
  if (!trash) {
    throw createError({
      statusCode: 400,
      message: 'This account has no Trash folder to keep the original in.',
    })
  }
  return trash
}

/** Uploads a message to a folder of the current account and returns where it landed. */
async function upload(
  makeClient: MakeClient,
  { mailAccountId, folder }: { mailAccountId: number; folder: string },
  message: { source: Buffer; flags: string[]; date?: Date },
): Promise<MailCopy> {
  const box = await localMailbox(folder)
  return await connected(makeClient, async client => {
    requireUidPlus(client)
    const remote = await client.status(folder, { uidValidity: true })
    if (box.uid_validity && box.uid_validity !== (remote ? remote.uidValidity?.toString() : undefined)) {
      throw new Error('The destination folder changed. Synchronize before moving mail.')
    }
    let stored
    await recordReporterImport(mailAccountId, message.source)
    try {
      stored = await client.append(folder, message.source, message.flags, message.date)
    } catch (error) {
      throw new UncertainTransfer(
        `The destination may have received the message: ${error instanceof Error ? error.message : error}`,
      )
    }
    if (!stored || !stored.uid || !stored.uidValidity) {
      throw new UncertainTransfer('The destination did not confirm the copy. Synchronize before retrying.')
    }
    return { mailAccountId, folder, uid: stored.uid, uidValidity: stored.uidValidity.toString() }
  })
}

/** Moves one message into a folder of another mail account. */
export async function transferMessage(
  messageId: number,
  destination: { mailAccountId: number; folder: string },
  makeClient: MakeClient,
): Promise<MailActionChange> {
  const source = await accountForMessage(messageId)
  if (!source) throw createError({ statusCode: 400, message: 'This message has no mail account.' })
  return await inMailAccountScope(source.id, async () => {
    const trash = await originalTrash()
    const start = await mailLocation(messageId)
    return await folderLease([start.path, trash], async () =>
      connected(makeClient, async client => {
        const row = await mailLocation(messageId)
        const lock = await client.getMailboxLock(row.path, { readOnly: false })
        try {
          verifyMailbox(client, row)
          requireUidPlus(client, row.path !== trash)
          const item = await client.fetchOne(
            row.uid,
            { uid: true, flags: true, source: true, internalDate: true },
            { uid: true },
          )
          if (!item || !item.source) throw new Error('The message was removed from the server.')
          const flags = [...(item.flags || [])].sort()
          const kept = flags.filter(flag => portableFlags.includes(flag))
          const copy = await inOtherMailAccount(destination.mailAccountId, async () =>
            folderLease([destination.folder], async () =>
              upload(makeClient, destination, {
                source: item.source!,
                flags: kept,
                date: item.internalDate instanceof Date ? item.internalDate : undefined,
              }),
            ),
          )
          const original = await keepOriginal(client, row, trash, source.id)
          await repoint(messageId, copy, kept, original.folder === row.path ? undefined : row.mailbox_id)
          return {
            id: messageId,
            before: { folder: row.path, flags, mailAccountId: source.id },
            after: { folder: copy.folder, flags: kept, mailAccountId: copy.mailAccountId },
            transfer: { original, copy },
          }
        } finally {
          lock.release()
        }
      }),
    )
  })
}
/** Moves the original into Trash (it may already be there) and returns where it now is. */
async function keepOriginal(
  client: ImapFlow,
  row: { uid: number; path: string; uid_validity: string },
  trash: string,
  mailAccountId: number,
): Promise<MailCopy> {
  if (row.path === trash) return { mailAccountId, folder: trash, uid: row.uid, uidValidity: row.uid_validity }
  try {
    const moved = await client.messageMove(row.uid, trash, { uid: true })
    const uid = moved && moved.uidMap?.get(row.uid)
    if (!moved || !uid || !moved.uidValidity) throw new Error('the server did not confirm the move')
    return { mailAccountId, folder: trash, uid, uidValidity: moved.uidValidity.toString() }
  } catch (error) {
    throw new UncertainTransfer(
      `Copied, but the original may still be in ${row.path}: ${error instanceof Error ? error.message : error}`,
    )
  }
}
/**
 * The local message now stands for the copy in the destination; the original in Trash arrives by
 * sync as its own row. `left` is the folder the original moved out of, if it moved.
 */
async function repoint(messageId: number, copy: MailCopy, flags: string[], left?: number) {
  const target = await inOtherMailAccount(copy.mailAccountId, async () => await localMailbox(copy.folder))
  await transaction(async () => {
    await db()
      .prepare('UPDATE messages SET mailbox_id=?,uid=?,flags=? WHERE id=?')
      .run(target.id, copy.uid, JSON.stringify(flags), messageId)
    await db()
      .prepare(
        'UPDATE mailboxes SET uid_validity=?,last_uid=GREATEST(last_uid,?),remote_count=remote_count+1 WHERE id=?',
      )
      .run(copy.uidValidity, copy.uid, target.id)
    if (left) {
      await db().prepare('UPDATE mailboxes SET remote_count=GREATEST(0,remote_count-1) WHERE id=?').run(left)
    }
  })
}

/**
 * Undoes a transfer: the original comes back from Trash to its folder, then the copy is removed
 * from the destination. Returns the restored change.
 */
export async function undoTransfer(
  change: MailActionChange,
  makeClient: MakeClient,
): Promise<MailActionChange> {
  const { original, copy } = change.transfer!
  const restored = await inMailAccountScope(original.mailAccountId, async () =>
    folderLease([original.folder, change.before.folder], async () =>
      connected(makeClient, async client => await restoreOriginal(client, original, change.before.folder)),
    ),
  )
  const home = await inMailAccountScope(
    original.mailAccountId,
    async () => await localMailbox(change.before.folder),
  )
  const from = await inOtherMailAccount(copy.mailAccountId, async () => await localMailbox(copy.folder))
  await transaction(async () => {
    await db()
      .prepare('UPDATE messages SET mailbox_id=?,uid=?,flags=? WHERE id=?')
      .run(home.id, restored.uid, JSON.stringify(change.before.flags), change.id)
    await db()
      .prepare('UPDATE mailboxes SET last_uid=GREATEST(last_uid,?),remote_count=remote_count+1 WHERE id=?')
      .run(restored.uid, home.id)
    await db().prepare('UPDATE mailboxes SET remote_count=GREATEST(0,remote_count-1) WHERE id=?').run(from.id)
  })
  await inOtherMailAccount(copy.mailAccountId, async () =>
    folderLease([copy.folder], async () =>
      connected(makeClient, async client => await removeCopy(client, copy)),
    ),
  )
  return { id: change.id, before: change.after, after: change.before }
}
async function selectExact(client: ImapFlow, place: MailCopy) {
  const lock = await client.getMailboxLock(place.folder, { readOnly: false })
  if (client.mailbox && client.mailbox.uidValidity.toString() !== place.uidValidity) {
    lock.release()
    throw createError({
      statusCode: 409,
      message: `${place.folder} changed on the server since the move. Synchronize before undoing it.`,
    })
  }
  return lock
}
async function restoreOriginal(client: ImapFlow, original: MailCopy, folder: string) {
  if (original.folder === folder) return { uid: original.uid }
  const lock = await selectExact(client, original)
  try {
    const moved = await client.messageMove(original.uid, folder, { uid: true })
    const uid = moved && moved.uidMap?.get(original.uid)
    if (!uid) throw new Error('The original could not be found in Trash.')
    return { uid }
  } finally {
    lock.release()
  }
}
async function removeCopy(client: ImapFlow, copy: MailCopy) {
  const lock = await selectExact(client, copy)
  try {
    if (!(await client.messageDelete(copy.uid, { uid: true }))) {
      throw new Error(`The original is back, but the copy in ${copy.folder} could not be removed.`)
    }
  } finally {
    lock.release()
  }
}
