import { db } from './db'
import { inMessageScope } from './mail-accounts'
import { mailFolder } from './mail-preferences'
import { imapClient, syncMailbox } from './mail'
import { folderLease, mailLocation, verifyMailbox } from './mail-actions'
import { inDraftScope, draftRow } from './mail-compose'
import { buildDraftMail } from './mail-mime'

export async function fileSent(id: string) {
  const row = await draftRow(id)
  await inDraftScope(id, async () => await fileSentInScope(id))
  if (row.source_message_id && JSON.parse(row.data).inReplyTo) {
    await markAnswered(row.source_message_id).catch(() => {
      // The reply is filed. A moved or missing original does not require another submission.
    })
  }
}
async function markAnswered(messageId: number) {
  await inMessageScope(messageId, async () => {
    const client = await imapClient()
    try {
      await client.connect()
      const source = await mailLocation(messageId)
      await folderLease([source.path], async () => {
        const lock = await client.getMailboxLock(source.path, { readOnly: false })
        try {
          verifyMailbox(client, source)
          const remote = await client.fetchOne(source.uid, { flags: true }, { uid: true })
          if (remote && (await client.messageFlagsAdd(source.uid, ['\\Answered'], { uid: true }))) {
            await db()
              .prepare('UPDATE messages SET flags=? WHERE id=?')
              .run(JSON.stringify([...new Set([...(remote.flags || []), '\\Answered'])].sort()), source.id)
          }
        } finally {
          lock.release()
        }
      })
    } finally {
      await client.logout().catch(() => client.close())
    }
  })
}
async function fileSentInScope(id: string) {
  const row = await draftRow(id)
  const folder = await mailFolder('sent')
  const client = await imapClient()
  try {
    await client.connect()
    await folderLease([folder], async () => {
      const lock = await client.getMailboxLock(folder, { readOnly: false })
      try {
        const existing =
          (await client.search({ header: { 'message-id': row.message_id } }, { uid: true })) || []
        if (!existing.length) {
          const result = await client.append(folder, await buildDraftMail(id, true), ['\\Seen'])
          if (!result) throw new Error('Could not file the sent message.')
        }
      } finally {
        lock.release()
      }
    })
    if (row.remote_uid && row.remote_folder) {
      await folderLease([row.remote_folder], async () => {
        const lock = await client.getMailboxLock(row.remote_folder!, { readOnly: false })
        try {
          if (
            client.mailbox &&
            client.mailbox.uidValidity.toString() === row.remote_validity &&
            (client.capabilities.has('UIDPLUS') || client.capabilities.has('IMAP4rev2'))
          ) {
            await client.messageDelete(row.remote_uid!, { uid: true })
          }
        } finally {
          lock.release()
        }
      })
    }
    await syncMailbox(client, folder)
    await db()
      .prepare("UPDATE mail_drafts SET state='sent',error=NULL,updated_at=? WHERE id=?")
      .run(Date.now(), id)
  } finally {
    await client.logout().catch(() => client.close())
  }
}
