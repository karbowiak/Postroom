import { db } from './db'
import { imapClient } from './mail'
import { getMailAccount, withMailAccount } from './mail-accounts'
import {
  markInline,
  structureInlineParts,
  uncheckedInlineSQL,
  type BodyPart,
  type StoredAttachment,
} from './attachment-inline'
import { junkRule } from './junk-index'

type Unchecked = {
  id: number
  uid: number
  attachments: string
  mailboxId: number
  path: string
  uidValidity: string
  mailAccountId: number
}
const batchSize = 500

/** Mail synced before Postroom marked inline images. Junk waits until it leaves junk. */
async function unchecked(limit: number) {
  const rule = await junkRule()
  return await db()
    .prepare(
      `SELECT m.id,m.uid,m.attachments,b.id AS "mailboxId",b.path,b.uid_validity AS "uidValidity",
         b.mail_account_id AS "mailAccountId"
       FROM messages m JOIN mailboxes b ON b.account_id=m.account_id AND b.id=m.mailbox_id
       WHERE ${uncheckedInlineSQL('m')} AND ${rule.sql}
       ORDER BY b.mail_account_id,b.id,m.uid LIMIT ?`,
    )
    .all<Unchecked>(...rule.params, limit)
}
export async function inlineCheckDue() {
  return (await unchecked(1)).length > 0
}

async function save(row: Unchecked, structure: BodyPart | undefined) {
  const stored = JSON.parse(row.attachments) as StoredAttachment[]
  await db()
    .prepare('UPDATE messages SET attachments=? WHERE id=?')
    .run(JSON.stringify(markInline(stored, structureInlineParts(structure))), row.id)
}

/** Reads the BODYSTRUCTURE of one folder's unchecked messages, read-only. It never fetches a body. */
async function checkFolder(client: Awaited<ReturnType<typeof imapClient>>, rows: Unchecked[]) {
  const lock = await client.getMailboxLock(rows[0]!.path, { readOnly: true })
  try {
    // A folder that the server renumbered waits for sync to load it again.
    if (client.mailbox === false || client.mailbox.uidValidity.toString() !== rows[0]!.uidValidity) return 0
    const byUid = new Map(rows.map(row => [Number(row.uid), row]))
    const seen = new Set<number>()
    for await (const item of client.fetch(
      [...byUid.keys()].join(','),
      { uid: true, bodyStructure: true },
      { uid: true },
    )) {
      const row = byUid.get(item.uid)
      if (!row) continue
      seen.add(item.uid)
      await save(row, item.bodyStructure as BodyPart | undefined)
    }
    // A message the server no longer has gets no inline marks; the next sync removes it.
    for (const [uid, row] of byUid) if (!seen.has(uid)) await save(row, undefined)
    return byUid.size
  } finally {
    lock.release()
  }
}

/** One run: up to 500 messages, grouped by mail account and folder, one connection per account. */
export async function checkInlineAttachments() {
  const rows = await unchecked(batchSize)
  const accounts = new Map<number, Map<number, Unchecked[]>>()
  for (const row of rows) {
    const folders = accounts.get(Number(row.mailAccountId)) || new Map<number, Unchecked[]>()
    folders.set(Number(row.mailboxId), [...(folders.get(Number(row.mailboxId)) || []), row])
    accounts.set(Number(row.mailAccountId), folders)
  }
  let checked = 0
  for (const [mailAccountId, folders] of accounts) {
    await withMailAccount(await getMailAccount(mailAccountId), async () => {
      const client = await imapClient()
      try {
        await client.connect()
        for (const folderRows of folders.values()) checked += await checkFolder(client, folderRows)
      } finally {
        await client.logout().catch(() => client.close())
      }
    })
  }
  return { checked }
}
