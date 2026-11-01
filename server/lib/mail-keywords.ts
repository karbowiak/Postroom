import { mailTagKeyword } from '../../shared/mail-keywords'
import type { ImapFlow } from 'imapflow'
import { db, safeError, withLease } from './db'
import { identitySQL } from './mail-identity'
import { recordAnnotation } from './tags'
import { mailPreferences } from './mail-preferences'
import { publishEvent } from './events'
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
export async function queueKeyword(identity: string, tagId: number) {
  if (!(await mailPreferences()).mirrorLabels) return
  await db()
    .prepare(
      `INSERT INTO mail_keyword_jobs(identity,tag_id,available_at,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(account_id,identity,tag_id) DO UPDATE SET state='queued',attempts=0,error=NULL,available_at=excluded.available_at,updated_at=GREATEST(mail_keyword_jobs.updated_at+1,excluded.updated_at)`,
    )
    .run(identity, tagId, Date.now(), Date.now())
}
export async function keywordStatus() {
  return {
    pending: (
      (await db().prepare("SELECT count(*) AS n FROM mail_keyword_jobs WHERE state!='failed'").get()) as {
        n: number
      }
    ).n,
    failed: (
      (await db().prepare("SELECT count(*) AS n FROM mail_keyword_jobs WHERE state='failed'").get()) as {
        n: number
      }
    ).n,
    errors: (await db()
      .prepare(
        'SELECT t.name,j.error FROM mail_keyword_jobs j JOIN mail_tags t ON t.id=j.tag_id WHERE j.error IS NOT NULL ORDER BY j.updated_at DESC LIMIT 5',
      )
      .all()) as {
      name: string
      error: string
    }[],
  }
}
export async function retryKeywords() {
  await db()
    .prepare(
      "UPDATE mail_keyword_jobs SET state='queued',attempts=0,available_at=?,error=NULL,updated_at=updated_at+1 WHERE state='failed'",
    )
    .run(Date.now())
  await publishEvent('tags', { kind: 'keyword-retry' })
  return await keywordStatus()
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
        .prepare('SELECT 1 FROM mail_keyword_jobs WHERE identity=? AND tag_id=?')
        .get(row.identity, tag.id)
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
    await db().prepare("UPDATE mail_keyword_jobs SET state='retry' WHERE state='running'").run()
    const jobs = (await db()
      .prepare(
        "SELECT * FROM mail_keyword_jobs WHERE state IN ('queued','retry') AND available_at<=? ORDER BY updated_at LIMIT 30",
      )
      .all(Date.now())) as {
      identity: string
      tag_id: number
      updated_at: number
      attempts: number
    }[]
    if (!jobs.length) return { processed: 0 }
    const client = await (makeClient || imapClient)()
    let processed = 0
    try {
      await client.connect()
      for (const job of jobs) {
        try {
          const keyword = await ensureTagKeyword(job.tag_id)
          await db()
            .prepare(
              "UPDATE mail_keyword_jobs SET state='running' WHERE identity=? AND tag_id=? AND updated_at=?",
            )
            .run(job.identity, job.tag_id, job.updated_at)
          const copies = (await db()
            .prepare(`SELECT m.id FROM messages m WHERE ${identitySQL()}=?`)
            .all(job.identity)) as {
            id: number
          }[]
          if (!copies.length) {
            throw new Error('The message is not currently indexed. Synchronize to retry label mirroring.')
          }
          for (const copy of copies) {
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
                  .get(job.identity, job.tag_id))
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
          }
          await db()
            .prepare('DELETE FROM mail_keyword_jobs WHERE identity=? AND tag_id=? AND updated_at=?')
            .run(job.identity, job.tag_id, job.updated_at)
          processed++
        } catch (error) {
          await db()
            .prepare(
              'UPDATE mail_keyword_jobs SET state=?,attempts=attempts+1,error=?,available_at=? WHERE identity=? AND tag_id=? AND updated_at=?',
            )
            .run(
              job.attempts >= 4 ? 'failed' : 'retry',
              safeError(error),
              Date.now() + Math.min(300000, 5000 * 2 ** job.attempts),
              job.identity,
              job.tag_id,
              job.updated_at,
            )
        }
      }
    } catch (error) {
      for (const job of jobs) {
        await db()
          .prepare(
            'UPDATE mail_keyword_jobs SET state=?,attempts=attempts+1,error=?,available_at=? WHERE identity=? AND tag_id=? AND updated_at=?',
          )
          .run(
            job.attempts >= 4 ? 'failed' : 'retry',
            safeError(error),
            Date.now() + 30000,
            job.identity,
            job.tag_id,
            job.updated_at,
          )
      }
    } finally {
      await client.logout().catch(() => client.close())
    }
    await publishEvent('tags', { kind: 'keywords-synced', processed })
    await publishEvent('mail', { kind: 'keywords-synced' })
    return { processed, ...(await keywordStatus()) }
  })
}
