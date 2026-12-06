import { mailTagKeyword } from '../../shared/mail-keywords'
import type { ImapFlow } from 'imapflow'
import { db, safeError, withLease } from './db'
import { identitySQL } from './mail-identity'
import { recordAnnotation } from './tags'
import { mailPreferences } from './mail-preferences'
import { publishEvent } from './events'
import { currentMailAccount, inMessageScope } from './mail-accounts'
import { claimWork, enqueueWork, failWork, finishWork } from './work-items'
import { databaseAccountId } from './postgres'
import { accountJobKey, enqueue } from './job-queue'
export async function ensureTagKeyword(tagId: number) {
  const tag = (await db().prepare('SELECT id,name,imap_keyword FROM mail_tags WHERE id=?').get(tagId)) as {
    id: number
    name: string
    imap_keyword: string | null
  } | null
  if (!tag) throw new Error('Label no longer exists.')
  if (tag.imap_keyword) return tag.imap_keyword
  const keyword = mailTagKeyword(tag)
  await db()
    .prepare('UPDATE mail_tags SET imap_keyword=? WHERE id=? AND imap_keyword IS NULL')
    .run(keyword, tagId)
  return keyword
}
export async function wakeKeywordJob() {
  const accountId = databaseAccountId()!
  await enqueue('mail:keywords', { accountId, singletonKey: accountJobKey('mail:keywords', accountId) })
}
export async function queueKeyword(identity: string, tagId: number) {
  if (!(await mailPreferences()).mirrorLabels) return
  // Always starts over: a label changed again while it was being mirrored is mirrored again.
  await enqueueWork('mirror', [mirrorItem(identity, tagId)], 'always')
  await wakeKeywordJob()
}
const mirrorItem = (identity: string, tagId: number) => ({
  key: `${tagId}:${identity}`,
  ref: tagId,
  subject: identity,
})
export async function keywordStatus() {
  return {
    pending: (
      (await db()
        .prepare(
          "SELECT count(*) AS n FROM work_items WHERE kind='mirror' AND state IN ('queued','running','retry')",
        )
        .get()) as {
        n: number
      }
    ).n,
    failed: (
      (await db()
        .prepare("SELECT count(*) AS n FROM work_items WHERE kind='mirror' AND state='failed'")
        .get()) as {
        n: number
      }
    ).n,
    errors: (await db()
      .prepare(
        `SELECT t.name,j.error FROM work_items j JOIN mail_tags t ON t.id=j.ref
        WHERE j.kind='mirror' AND j.error IS NOT NULL AND j.state IN ('retry','failed') ORDER BY j.updated_at DESC LIMIT 5`,
      )
      .all()) as {
      name: string
      error: string
    }[],
  }
}
export async function reconcileRemoteLabels(messageId: number, flags: string[]) {
  if (!(await mailPreferences()).mirrorLabels) return
  const row = (await db()
    .prepare(`SELECT ${identitySQL()} AS identity FROM messages m WHERE id=?`)
    .get(messageId)) as {
    identity: string
  } | null
  if (!row) return
  const keywords = new Set(flags.map(flag => flag.toLowerCase()))
  for (const tag of (await db()
    .prepare('SELECT id,name,imap_keyword FROM mail_tags WHERE imap_keyword IS NOT NULL')
    .all()) as {
    id: number
    name: string
    imap_keyword: string
  }[]) {
    if (
      await db()
        .prepare(
          "SELECT 1 FROM work_items WHERE kind='mirror' AND item_key=? AND state NOT IN ('done','cancelled')",
        )
        .get(mirrorItem(row.identity, tag.id).key)
    ) {
      continue
    }
    const current = (await db()
      .prepare('SELECT state FROM mail_annotations WHERE identity=? AND tag_id=?')
      .get(row.identity, tag.id)) as {
      state: string
    } | null
    const present = keywords.has(tag.imap_keyword.toLowerCase())
    if (present && current?.state !== 'accepted') {
      await recordAnnotation(
        row.identity,
        tag,
        'manual',
        'accepted',
        null,
        null,
        'Updated in another mail client',
        false,
      )
    } else if (!present && current?.state === 'accepted') {
      await recordAnnotation(
        row.identity,
        tag,
        'manual',
        'rejected',
        null,
        null,
        'Removed in another mail client',
        false,
      )
    }
  }
}
export async function processKeywords(makeClient?: () => ImapFlow | Promise<ImapFlow>) {
  const { imapClient } = await import('./mail')
  const { mailLocation, folderLease, verifyMailbox } = await import('./mail-actions')
  if (!(await mailPreferences()).mirrorLabels) return { paused: true }
  return await withLease('mail:keywords', async () => {
    const jobs = await claimWork('mirror', 30)
    if (!jobs.length) return { processed: 0 }
    // Copies can sit in different mail accounts: one connection per account, opened when needed.
    const connections = new Map<number, ImapFlow>()
    const connection = async () => {
      const id = (await currentMailAccount())?.id ?? 0
      if (!connections.has(id)) {
        const client = await (makeClient || imapClient)()
        await client.connect()
        connections.set(id, client)
      }
      return connections.get(id)!
    }
    let processed = 0
    try {
      for (const job of jobs) {
        try {
          const keyword = await ensureTagKeyword(job.ref!)
          const copies = (await db()
            .prepare(`SELECT m.id FROM messages m WHERE ${identitySQL()}=?`)
            .all(job.subject)) as {
            id: number
          }[]
          if (!copies.length) {
            throw new Error('The message is not currently indexed. Synchronize to retry label mirroring.')
          }
          for (const copy of copies) {
            await inMessageScope(copy.id, async () => {
              const client = await connection()
              const path = (await mailLocation(copy.id)).path
              await folderLease([path], async () => {
                const row = await mailLocation(copy.id)
                const lock = await client.getMailboxLock(row.path, { readOnly: false })
                try {
                  verifyMailbox(client, row)
                  const box = client.mailbox
                  if (!box || !(box.permanentFlags?.has('\\*') || box.permanentFlags?.has(keyword))) {
                    throw new Error('The mail server does not allow this label keyword.')
                  }
                  const wanted = !!(await db()
                    .prepare(
                      "SELECT 1 FROM mail_annotations WHERE identity=? AND tag_id=? AND state='accepted'",
                    )
                    .get(job.subject, job.ref))
                  const item = await client.fetchOne(row.uid, { flags: true }, { uid: true })
                  if (!item) throw new Error('Message was removed from the mail server.')
                  const flags = [...(item.flags || [])]
                  const existing = flags.find(flag => flag.toLowerCase() === keyword.toLowerCase())
                  if (wanted && !existing) {
                    if (!(await client.messageFlagsAdd(row.uid, [keyword], { uid: true }))) {
                      throw new Error('The server rejected this label.')
                    }
                    flags.push(keyword)
                  } else if (!wanted && existing) {
                    if (!(await client.messageFlagsRemove(row.uid, [existing], { uid: true }))) {
                      throw new Error('The server rejected removing this label.')
                    }
                    flags.splice(flags.indexOf(existing), 1)
                  }
                  await db()
                    .prepare('UPDATE messages SET flags=? WHERE id=?')
                    .run(JSON.stringify(flags.sort()), copy.id)
                } finally {
                  lock.release()
                }
              })
            })
          }
          processed += (await finishWork([job])).length
        } catch (error) {
          await failWork([job], safeError(error))
        }
      }
    } catch (error) {
      // The connection failed: whatever was not finished retries later.
      await failWork(jobs, safeError(error))
    } finally {
      for (const client of connections.values()) await client.logout().catch(() => client.close())
    }
    await publishEvent('tags', { kind: 'keywords-synced', processed })
    await publishEvent('mail', { kind: 'keywords-synced' })
    return { processed, ...(await keywordStatus()) }
  })
}
