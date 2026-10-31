import { createError } from 'h3'
import type { ImapFlow } from 'imapflow'
import { db, safeError, transaction } from './db'
import { imapClient } from './mail'
import { folderLease, mailLocation, verifyMailbox } from './mail-actions'
import { publishEvent } from './events'
import { mailPreferences } from './mail-preferences'

export function validUserFlag(flag: string) {
  if (flag.startsWith('\\')) return ['\\Seen', '\\Flagged', '\\Answered', '\\Draft'].includes(flag)
  return (
    /^[^\s(){}%*"\\\]]{1,128}$/.test(flag) &&
    ![...flag].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    !flag.toLowerCase().startsWith('postroom-')
  )
}
async function connected<T>(work: (client: ImapFlow) => Promise<T>, makeClient = imapClient) {
  const client = makeClient()
  const timer = setTimeout(() => client.close(), 25_000)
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
  const initial = mailLocation(id)
  return folderLease([initial.path], async () => {
    const row = mailLocation(id)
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
      db().prepare('UPDATE messages SET flags=? WHERE id=?').run(JSON.stringify(updated), id)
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
  return connected(async client => {
    const changes: { id: number; flags: string[] }[] = []
    const failures: { id: number; error: string }[] = []
    for (const id of new Set(ids)) {
      try {
        changes.push(await flagsForMessage(client, id, flags, add))
      } catch (error) {
        failures.push({ id, error: safeError(error) })
      }
    }
    publishEvent('mail', { kind: 'flags' })
    return { changes, failures }
  }, makeClient)
}

export async function manageMailFolder(
  action: 'create' | 'rename',
  path: string,
  destination?: string,
  makeClient = imapClient,
) {
  if (
    /^INBOX$/i.test(path) ||
    !path.trim() ||
    /[\r\n]/.test(path + (destination || '')) ||
    (path + (destination || '')).includes(String.fromCharCode(0))
  ) {
    throw createError({ statusCode: 400, message: 'Choose a valid folder path; Inbox cannot be renamed.' })
  }
  if (action === 'rename' && (!destination?.trim() || /^INBOX$/i.test(destination))) {
    throw createError({ statusCode: 400, message: 'Provide a valid destination path.' })
  }
  const existing = db().prepare('SELECT special_use FROM mailboxes WHERE path=?').get(path) as {
    special_use: string | null
  } | null
  if (action === 'rename' && existing?.special_use) {
    throw createError({
      statusCode: 409,
      message: 'Rename ordinary folders only; configured special folders must be managed in mail settings.',
    })
  }
  return connected(
    async client =>
      folderLease([path, ...(destination ? [destination] : [])], async () => {
        const remote = await client.list()
        const folder = remote.find(item => item.path === path)
        if (action === 'create') {
          if (folder) return { created: false, exists: true, path }
          if (!(await client.mailboxCreate(path))) {
            throw createError({ statusCode: 502, message: 'Server did not confirm folder creation.' })
          }
          db().prepare('INSERT OR IGNORE INTO mailboxes(path,name) VALUES(?,?)').run(path, path)
        } else {
          if (!folder) throw createError({ statusCode: 404, message: 'Folder not found on the server.' })
          const prefix = path + folder.delimiter
          const protectedPaths = [
            ...Object.values(mailPreferences().folders),
            ...remote.filter(item => !!item.specialUse).map(item => item.path),
          ]
          if (protectedPaths.some(value => value === path || value.startsWith(prefix))) {
            throw createError({
              statusCode: 409,
              message:
                'This folder contains a configured special mailbox. Rename it in mail settings instead.',
            })
          }
          if (remote.some(item => item.path === destination)) {
            throw createError({ statusCode: 409, message: 'Destination already exists.' })
          }
          if (!(await client.mailboxRename(path, destination!))) {
            throw createError({ statusCode: 502, message: 'Server did not confirm folder rename.' })
          }
          const rows = db()
            .prepare('SELECT id,path FROM mailboxes WHERE path=? OR substr(path,1,?)=?')
            .all(path, prefix.length, prefix) as { id: number; path: string }[]
          transaction(() => {
            for (const row of rows) {
              const next = destination! + row.path.slice(path.length)
              db()
                .prepare('UPDATE mailboxes SET path=?,name=? WHERE id=?')
                .run(next, next.split(folder.delimiter).at(-1)!, row.id)
            }
          })
        }
        publishEvent('mail', { kind: 'folder', path: destination || path })
        return { applied: true, action, path, destination }
      }),
    makeClient,
  )
}
