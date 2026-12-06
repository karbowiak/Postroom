import { createError } from 'h3'
import type { ImapFlow } from 'imapflow'
import { db, safeError, transaction } from './db'
import { imapClient } from './mail'
import { folderLease, mailLocation, verifyMailbox } from './mail-actions'
import { publishEvent } from './events'
import { mailFolder, mailPreferences } from './mail-preferences'
import { accountForMessage, inMailAccountScope, mailboxScope } from './mail-accounts'
export function validUserFlag(flag: string) {
  if (flag.startsWith('\\')) return ['\\Seen', '\\Flagged', '\\Answered', '\\Draft'].includes(flag)
  return (
    /^[^\s(){}%*"\\\]]{1,128}$/.test(flag) &&
    ![...flag].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    !flag.toLowerCase().startsWith('postroom-')
  )
}
async function connected<T>(work: (client: ImapFlow) => Promise<T>, makeClient = imapClient) {
  const client = await makeClient()
  const timer = setTimeout(() => client.close(), 25000)
  timer.unref()
  try {
    await client.connect()
    return await work(client)
  } finally {
    clearTimeout(timer)
    await client.logout().catch(() => client.close())
  }
}
async function flagsForMessage(client: ImapFlow, id: number, flags: string[], add: boolean) {
  const initial = await mailLocation(id)
  return await folderLease([initial.path], async () => {
    const row = await mailLocation(id)
    const lock = await client.getMailboxLock(row.path, { readOnly: false })
    try {
      verifyMailbox(client, row)
      const permanent = client.mailbox ? client.mailbox.permanentFlags : undefined
      if (flags.some(flag => !permanent?.has(flag) && (flag.startsWith('\\') || !permanent?.has('\\*')))) {
        throw createError({ statusCode: 409, message: 'The server does not allow one of these flags.' })
      }
      const item = await client.fetchOne(row.uid, { flags: true }, { uid: true })
      if (!item) throw createError({ statusCode: 404, message: 'Message no longer exists.' })
      const current = new Set(item.flags || [])
      const method = add ? 'messageFlagsAdd' : 'messageFlagsRemove'
      if (!(await client[method](row.uid, flags, { uid: true }))) {
        throw createError({ statusCode: 502, message: 'Server did not confirm the flag change.' })
      }
      for (const flag of flags) {
        const existing = [...current].find(value => value.toLowerCase() === flag.toLowerCase())
        if (existing) current.delete(existing)
        if (add) current.add(flag)
      }
      const updated = [...current].sort()
      await db().prepare('UPDATE messages SET flags=? WHERE id=?').run(JSON.stringify(updated), id)
      return { id, flags: updated }
    } finally {
      lock.release()
    }
  })
}
export async function changeMailFlags(ids: number[], flags: string[], add: boolean, makeClient = imapClient) {
  if (!flags.length || flags.some(flag => !validUserFlag(flag))) {
    throw createError({
      statusCode: 400,
      message:
        'Use Seen, Flagged, Answered, Draft or ordinary IMAP keywords. Deleted/Recent and Postroom-managed label keywords are not accepted.',
    })
  }
  const changes: { id: number; flags: string[] }[] = []
  const failures: { id: number; error: string }[] = []
  // One connection per mail account the messages belong to.
  const groups = new Map<number | null, number[]>()
  for (const id of new Set(ids)) {
    const owner = (await accountForMessage(id))?.id ?? null
    groups.set(owner, [...(groups.get(owner) || []), id])
  }
  for (const [owner, group] of groups) {
    await inMailAccountScope(owner ?? undefined, async () =>
      connected(async client => {
        for (const id of group) {
          try {
            changes.push(await flagsForMessage(client, id, flags, add))
          } catch (error) {
            failures.push({ id, error: safeError(error) })
          }
        }
      }, makeClient),
    )
  }
  await publishEvent('mail', { kind: 'flags' })
  return { changes, failures }
}
/** Deletes a folder and its subfolders, deepest first, after moving their mail to Trash. */
async function deleteFolderTree(
  client: ImapFlow,
  remote: Awaited<ReturnType<ImapFlow['list']>>,
  path: string,
  prefix: string,
  trash: string,
) {
  // Deepest first: most servers refuse to delete a folder that still has children.
  const doomed = remote
    .filter(item => item.path === path || item.path.startsWith(prefix))
    .sort((a, b) => b.path.length - a.path.length)
  let moved = 0
  for (const item of doomed) {
    if (item.flags?.has('\\Noselect')) continue
    const status = await client.status(item.path, { messages: true })
    const messages = status ? status.messages || 0 : 0
    if (!messages) continue
    const lock = await client.getMailboxLock(item.path, { readOnly: false })
    try {
      if (!(await client.messageMove('1:*', trash))) {
        throw createError({ statusCode: 502, message: `Could not move the mail in ${item.path} to Trash.` })
      }
      moved += messages
    } finally {
      lock.release()
    }
  }
  for (const item of doomed) {
    if (!(await client.mailboxDelete(item.path))) {
      throw createError({ statusCode: 502, message: `Server did not confirm deleting ${item.path}.` })
    }
  }
  // Cached messages go with their mailbox rows; the moved copies arrive with the next Trash sync.
  await db()
    .prepare(`DELETE FROM mailboxes WHERE (path=? OR substr(path,1,?)=?) AND ${(await mailboxScope()).sql}`)
    .run(path, prefix.length, prefix, ...(await mailboxScope()).params)
  await publishEvent('mail', { kind: 'folder', path })
  return { applied: true, action: 'delete' as const, path, deleted: doomed.length, moved }
}
/** Creates, renames or deletes a folder in a mail account (the current one unless `mailAccountId` says). */
export async function manageMailFolder(
  action: 'create' | 'rename' | 'delete',
  path: string,
  destination?: string,
  makeClient = imapClient,
  mailAccountId?: number,
) {
  return await inMailAccountScope(
    mailAccountId,
    async () => await manageFolder(action, path, destination, makeClient),
  )
}
async function manageFolder(
  action: 'create' | 'rename' | 'delete',
  path: string,
  destination: string | undefined,
  makeClient: typeof imapClient,
) {
  if (
    /^INBOX$/i.test(path) ||
    !path.trim() ||
    /[\r\n]/.test(path + (destination || '')) ||
    (path + (destination || '')).includes(String.fromCharCode(0))
  ) {
    throw createError({
      statusCode: 400,
      message: 'Choose a valid folder path; Inbox cannot be renamed or deleted.',
    })
  }
  if (action === 'rename' && (!destination?.trim() || /^INBOX$/i.test(destination))) {
    throw createError({ statusCode: 400, message: 'Provide a valid destination path.' })
  }
  const scope = await mailboxScope()
  const existing = (await db()
    .prepare(`SELECT special_use FROM mailboxes WHERE path=? AND ${scope.sql}`)
    .get(path, ...scope.params)) as {
    special_use: string | null
  } | null
  if (action !== 'create' && existing?.special_use) {
    throw createError({
      statusCode: 409,
      message: `${action === 'rename' ? 'Rename' : 'Delete'} ordinary folders only; configured special folders must be managed in mail settings.`,
    })
  }
  // Messages in a deleted folder go to Trash first, so deleting a folder never destroys mail.
  const trash = action === 'delete' ? await mailFolder('trash') : ''
  return await connected(
    async client =>
      await folderLease([path, ...(destination ? [destination] : [])], async () => {
        const remote = await client.list()
        const folder = remote.find(item => item.path === path)
        if (action === 'create') {
          if (folder) return { created: false, exists: true, path }
          if (!(await client.mailboxCreate(path))) {
            throw createError({ statusCode: 502, message: 'Server did not confirm folder creation.' })
          }
          const delimiter = remote.find(item => item.delimiter)?.delimiter || '/'
          await db()
            .prepare(
              'INSERT INTO mailboxes(mail_account_id,path,name,delimiter) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
            )
            .run(scope.params[0] ?? null, path, path.split(delimiter).at(-1)!, delimiter)
        } else {
          if (!folder) throw createError({ statusCode: 404, message: 'Folder not found on the server.' })
          const prefix = path + folder.delimiter
          const protectedPaths = [
            trash,
            ...Object.values((await mailPreferences()).folders),
            ...remote.filter(item => !!item.specialUse).map(item => item.path),
          ]
          if (protectedPaths.some(value => value === path || value.startsWith(prefix))) {
            throw createError({
              statusCode: 409,
              message: `This folder contains a configured special mailbox. ${action === 'rename' ? 'Rename' : 'Change'} it in mail settings instead.`,
            })
          }
          if (action === 'delete') return await deleteFolderTree(client, remote, path, prefix, trash)
          if (remote.some(item => item.path === destination)) {
            throw createError({ statusCode: 409, message: 'Destination already exists.' })
          }
          if (!(await client.mailboxRename(path, destination!))) {
            throw createError({ statusCode: 502, message: 'Server did not confirm folder rename.' })
          }
          const rows = (await db()
            .prepare(`SELECT id,path FROM mailboxes WHERE (path=? OR substr(path,1,?)=?) AND ${scope.sql}`)
            .all(path, prefix.length, prefix, ...scope.params)) as {
            id: number
            path: string
          }[]
          await transaction(async () => {
            for (const row of rows) {
              const next = destination! + row.path.slice(path.length)
              await db()
                .prepare('UPDATE mailboxes SET path=?,name=? WHERE id=?')
                .run(next, next.split(folder.delimiter).at(-1)!, row.id)
            }
          })
        }
        await publishEvent('mail', { kind: 'folder', path: destination || path })
        return { applied: true, action, path, destination }
      }),
    makeClient,
  )
}
