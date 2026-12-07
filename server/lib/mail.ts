import { recoverMovedMail } from './mail-recovery'
import { ImapFlow } from 'imapflow'
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser'
import { startSyncRun, finishSyncRun } from './sync-runs'
import { randomUUID } from 'node:crypto'
import { publishEvent } from './events'
import { arrivalBaseline, advanceArrivalBaseline, observeMailArrival } from './mail-arrivals'
import { db, hash, safeError, transaction, withLease } from './db'
import { chunkSource, indexUnlessJunk, junkRule, reconcileJunkIndex } from './junk-index'
import { syncedInline } from './attachment-inline'
import { reservedTestHost } from './reserved-hosts'
import { aiSettings, enqueueClassification } from './ai'
import {
  listMailAccounts,
  mailboxScope,
  mailCredentials,
  scopedMailAccount,
  withMailAccount,
  type MailAccount,
} from './mail-accounts'
import { folderLeaseName } from './mail-leases'
import {
  cacheParsedMail,
  prepareParsedMailCache,
  senderAddress,
  storeParsedMailCache,
} from './mail-render/cache'
import { authenticationReport } from './mail-render/authentication'
import { recordInboundReporter, reporterSchemaReady, sourceDigest } from './mail-render/reporter-observations'
import { cardSchemaReady } from './mail-card-store'
import { captureMailCardPhotos } from './mail-card-photos'
import { captureInboxCard, queueCardCopy, reconcileCardEligibility } from './mail-cards'
import { queueAccountJob } from './background-jobs'
import { reconcileRemoteLabels } from './mail-keywords'
import { serverLookup, assertServerHost } from './outbound-servers'
import type { MailCredentials } from './accounts'
export async function imapClient(live = false) {
  return mailClient(await mailCredentials(), live)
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
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 120000,
    disableAutoIdle: !live,
    maxIdleTime: 240000,
  })
  client.on('error', () => {
    /* connection operations report errors to the caller */
  })
  return client
}
export async function verifyMailLogin(
  email: string,
  password: string,
  server: Omit<MailCredentials, 'user' | 'password'>,
) {
  if (!email || !password) return false
  const client = mailClient({ ...server, user: email, password })
  try {
    await client.connect()
    return true
  } finally {
    await client.logout().catch(() => client.close())
  }
}
function addresses(value: AddressObject | AddressObject[] | undefined): string {
  if (!value) return ''
  return (Array.isArray(value) ? value : [value]).map(item => item.text || '').join(', ')
}
type MailboxRow = {
  id: number
  uid_validity: string
  last_uid: number
}
function dateValue(header: unknown, internal: unknown) {
  for (const value of [header, internal]) {
    if (value) {
      const date = new Date(value as string)
      if (Number.isFinite(+date)) return date.toISOString()
    }
  }
  return new Date().toISOString()
}
async function reconcileMailboxFlags(
  client: ImapFlow,
  mailboxId: number,
  cached: { id: number; uid: number; flags: string }[],
) {
  const known = new Map(cached.map(row => [row.uid, row]))
  let updated = 0
  for await (const item of client.fetch('1:*', { uid: true, flags: true })) {
    const flags = JSON.stringify([...(item.flags || [])].sort())
    const prior = known.get(item.uid)
    if (prior?.flags === flags) continue
    const row =
      prior ||
      (await db()
        .prepare('SELECT id FROM messages WHERE mailbox_id=? AND uid=?')
        .get<{ id: number }>(mailboxId, item.uid))
    if (!row) continue
    await reconcileRemoteLabels(row.id, [...(item.flags || [])])
    await db()
      .prepare('UPDATE messages SET flags=? WHERE mailbox_id=? AND uid=?')
      .run(flags, mailboxId, item.uid)
    updated++
  }
  return updated
}
export async function syncMailbox(client: ImapFlow, path: string) {
  const scope = await mailboxScope()
  return await withLease(await folderLeaseName(path), async () => {
    let local = (await db()
      .prepare(`SELECT id,uid_validity,last_uid FROM mailboxes WHERE path=? AND ${scope.sql}`)
      .get(path, ...scope.params)) as MailboxRow | undefined
    if (!local) throw new Error('Mailbox has not been discovered')
    const junk = await junkRule()
    const lock = await client.getMailboxLock(path, { readOnly: true })
    let processed = 0
    let removed = 0
    try {
      const remote = client.mailbox
      if (!remote) throw new Error('Mailbox could not be opened')
      const validity = remote.uidValidity.toString()
      if (local.uid_validity !== validity) {
        await transaction(async () => {
          await db().prepare('DELETE FROM messages WHERE mailbox_id=?').run(local!.id)
          await db()
            .prepare('UPDATE mailboxes SET uid_validity=?,last_uid=0 WHERE id=?')
            .run(validity, local!.id)
        })
        local = { ...local, uid_validity: validity, last_uid: 0 }
      }
      await db().prepare('UPDATE mailboxes SET remote_count=? WHERE id=?').run(remote.exists, local.id)
      const uids = remote.exists ? (await client.search({ all: true }, { uid: true })) || [] : []
      const baseline = await arrivalBaseline(local.id, validity, uids)
      const remoteSet = new Set(uids)
      const cached = (await db()
        .prepare('SELECT id,uid,flags FROM messages WHERE mailbox_id=?')
        .all(local.id)) as {
        id: number
        uid: number
        flags: string
      }[]
      await transaction(async () => {
        for (const row of cached) {
          if (!remoteSet.has(row.uid)) {
            if (
              await db()
                .prepare(
                  "SELECT 1 FROM mail_actions a,jsonb_array_elements_text(a.payload->'messageIds') j WHERE a.state IN ('running','uncertain') AND a.kind IN ('move','archive','trash','junk','not-junk') AND a.created_at>? AND j.value=?",
                )
                .get(Date.now() - 86400000, String(row.id))
            ) {
              continue
            }
            await db().prepare('DELETE FROM messages WHERE id=?').run(row.id)
            removed++
          }
        }
      })
      const cachedSet = new Set(cached.map(row => row.uid))
      const missing = uids.filter(uid => !cachedSet.has(uid)).sort((a, b) => b - a)
      const captureCards = missing.length > 0 && path.toLowerCase() === 'inbox' && (await cardSchemaReady())
      const captureReporter = missing.length > 0 && (await reporterSchemaReady())
      for (let offset = 0; offset < missing.length; offset += 30) {
        const ids: number[] = []
        for await (const item of client.fetch(
          missing.slice(offset, offset + 30),
          { source: true, flags: true, internalDate: true, size: true },
          { uid: true },
        )) {
          if (!item.source) throw new Error(`No message source for UID ${item.uid}`)
          const parsed = await simpleParser(item.source, { skipTextToHtml: true, skipImageLinks: true })
          const { digest, preparedCache } = await prepareSyncedCache(
            item.source,
            parsed,
            captureReporter,
            captureCards,
          )
          const text = parsed.text || ''
          const subject = parsed.subject || '(No subject)'
          const sender = addresses(parsed.from)
          const recipients = [addresses(parsed.to), addresses(parsed.cc)].filter(Boolean).join(', ')
          const attachments = parsed.attachments.map((file, index) => ({
            index,
            filename: file.filename || 'attachment',
            contentType: file.contentType,
            size: file.size,
            inline: syncedInline(file, parsed.html),
          }))
          let messageId = 0
          await transaction(async () => {
            const recovered = await recoverMovedMail(
              path,
              local!.id,
              item.uid,
              parsed.messageId || null,
              hash(`${subject}\n${sender}\n${recipients}\n${text}`),
              [...(item.flags || [])],
            )
            const row = recovered
              ? { id: recovered }
              : ((await db()
                  .prepare(
                    `INSERT INTO messages(mailbox_id,uid,message_id,subject,sender,recipients,date,text,snippet,flags,attachments,content_hash,size,indexed_at)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,mailbox_id,uid) DO UPDATE SET flags=excluded.flags RETURNING id`,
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
                  )) as {
                  id: number
                })
            if (!recovered) {
              await indexUnlessJunk(row.id, chunkSource({ subject, sender, recipients, text }), junk)
            }
            // The tag-first job can now see the calendar parts and original HTML as soon as the copy commits.
            await saveInboxCardEvidence(captureCards, path, row.id, parsed, preparedCache)
            await captureSyncedReporter(path, baseline, item, { id: row.id, recovered, digest, parsed })
            if (!recovered && (await aiSettings()).enabled) await enqueueClassification([row.id])
            ids.push(row.id)
            messageId = row.id
            await observeMailArrival({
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
            await db()
              .prepare('UPDATE mailboxes SET last_uid=GREATEST(last_uid,?) WHERE id=?')
              .run(item.uid, local!.id)
          })
          // MIME HTML/inline parts are a separate cache; MCP and embeddings keep
          // using the plain-text representation and existing annotation identity.
          await finishIndexedCopy(path, messageId, parsed, preparedCache, digest).catch(() => {})
          processed++
        }
        if (ids.length) await publishEvent('mail', { folder: path, kind: 'indexed', ids })
      }
      const flagsUpdated = uids.length ? await reconcileMailboxFlags(client, local.id, cached) : 0
      await db()
        .prepare('UPDATE mailboxes SET synced_at=?,error=NULL WHERE id=?')
        .run(new Date().toISOString(), local.id)
      await advanceArrivalBaseline(local.id, validity, uids)
      if (removed || flagsUpdated) {
        await publishEvent('mail', { folder: path, kind: 'reconciled', removed, flagsUpdated })
      }
      return { processed, removed, flagsUpdated }
    } finally {
      lock.release()
    }
  })
}
async function prepareSyncedCache(
  source: Buffer,
  parsed: ParsedMail,
  captureReporter: boolean,
  captureCards: boolean,
) {
  const digest = captureReporter ? sourceDigest(source) : undefined
  const preparedCache = captureCards
    ? await prepareParsedMailCache(parsed, digest).catch(() => undefined)
    : undefined
  return { digest, preparedCache }
}
async function captureSyncedReporter(
  path: string,
  baseline: number,
  item: { uid: number; internalDate?: Date | string; flags?: Set<string> },
  {
    id,
    recovered,
    digest,
    parsed,
  }: { id: number; recovered: number | null; digest?: string; parsed: ParsedMail },
) {
  if (!digest) return
  if (recovered) {
    // Move recovery matched indexed fields. Use freshly parsed bytes at the new location.
    await db().prepare('UPDATE mail_render_cache SET source_digest=NULL WHERE message_id=?').run(id)
    return
  }
  if (path.toLowerCase() !== 'inbox' || item.uid <= baseline) return
  const sender = senderAddress(parsed)
  const received = item.internalDate instanceof Date ? item.internalDate : undefined
  await recordInboundReporter(
    scopedMailAccount(),
    { digest, received, flags: item.flags },
    {
      sender,
      reporter: authenticationReport(parsed, sender).authservId,
    },
  )
}
async function saveInboxCardEvidence(
  capture: boolean,
  folder: string,
  id: number,
  parsed: ParsedMail,
  prepared: Awaited<ReturnType<typeof prepareParsedMailCache>> | undefined,
) {
  if (!capture) return
  await transaction(async () => {
    await captureInboxCard(folder, id, parsed)
    if (prepared) await storeParsedMailCache(id, prepared)
  }).catch(() => {})
}
async function finishIndexedCopy(
  folder: string,
  id: number,
  parsed: ParsedMail,
  prepared: Awaited<ReturnType<typeof prepareParsedMailCache>> | undefined,
  digest?: string,
) {
  if (!prepared) await cacheParsedMail(id, parsed, digest).catch(() => {})
  if (folder.toLowerCase() !== 'inbox') return
  await captureMailCardPhotos(id, parsed).catch(() => {})
  if (await queueCardCopy(id)) await queueAccountJob('mail:cards')
}
/**
 * Synchronizes mail accounts: the scoped one (a live folder change, an explicit account), or all of
 * them. Each account syncs under its own lease with its own connection.
 */
type ServiceOutcome = { accountId: number; result: Awaited<ReturnType<typeof syncAccountMail>> }
export async function syncMailServices(onlyFolders?: string[]) {
  const scoped = scopedMailAccount()
  // Fixture services on reserved test hosts have no server to reach.
  const accounts = scoped
    ? [scoped]
    : (await listMailAccounts()).filter(account => !reservedTestHost(account.host))
  const results: ServiceOutcome[] = []
  for (const account of accounts) {
    const result = await withMailAccount(account, () => syncAccountMail(account, onlyFolders))
    results.push({ accountId: account.id, result })
  }
  // Moves and junk flags change what may be indexed; keep junk out of the semantic index.
  await reconcileJunkIndex()
  await reconcileCardEligibility()
  return results
}
export function summarizeMailSync(results: ServiceOutcome[]) {
  if (!results.length) return { configured: false }
  if (results.length === 1) return results[0]!.result
  return {
    processed: results.reduce((sum, { result }) => sum + ('processed' in result ? result.processed : 0), 0),
    failures: results.reduce(
      (sum, { result }) => sum + ('failures' in result ? (result.failures ?? 1) : Number('error' in result)),
      0,
    ),
    skipped: results.some(({ result }) => 'skipped' in result && result.skipped),
  }
}
export async function syncMail(onlyFolders?: string[]) {
  return summarizeMailSync(await syncMailServices(onlyFolders))
}
async function reconcileFolders(accountId: number, all: Awaited<ReturnType<ImapFlow['list']>>) {
  for (const folder of all) {
    const selectable = !folder.flags.has('\\Noselect')
    await db()
      .prepare(
        `INSERT INTO mailboxes(mail_account_id,path,name,delimiter,selectable,special_use,remote_count) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(account_id,mail_account_id,path) DO UPDATE SET name=excluded.name,delimiter=excluded.delimiter,selectable=excluded.selectable,special_use=excluded.special_use`,
      )
      .run(
        accountId,
        folder.path,
        folder.name,
        folder.delimiter || '/',
        Number(selectable),
        folder.specialUse || null,
        0,
      )
  }
  const paths = new Set(all.map(folder => folder.path))
  for (const row of (await db()
    .prepare('SELECT id,path FROM mailboxes WHERE mail_account_id=?')
    .all(accountId)) as {
    id: number
    path: string
  }[]) {
    if (!paths.has(row.path)) await db().prepare('DELETE FROM mailboxes WHERE id=?').run(row.id)
  }
}
async function refreshFolderCount(client: ImapFlow, accountId: number, path: string) {
  const remote = await client.status(path, { messages: true })
  if (!remote) return
  await db()
    .prepare('UPDATE mailboxes SET remote_count=? WHERE mail_account_id=? AND path=?')
    .run(remote.messages || 0, accountId, path)
}
async function syncAccountMail(account: MailAccount, onlyFolders?: string[]) {
  const runId = randomUUID()
  return await withLease(
    onlyFolders ? `sync:target:${account.id}:${hash(onlyFolders.join('\n'))}` : `sync:mail:${account.id}`,
    async () => {
      let client: ImapFlow | undefined
      let processed = 0
      const failures: string[] = []
      let skipped = false
      await startSyncRun(runId, 'mail')
      try {
        client = await imapClient()
        await client.connect()
        const all = await client.list()
        await reconcileFolders(account.id, all)
        const folders = all
          .filter(
            folder => !folder.flags.has('\\Noselect') && (!onlyFolders || onlyFolders.includes(folder.path)),
          )
          .sort((a, b) => Number(b.path.toLowerCase() === 'inbox') - Number(a.path.toLowerCase() === 'inbox'))
        for (const folder of folders) {
          await db().prepare('UPDATE sync_runs SET detail=? WHERE id=?').run(folder.path, runId)
          try {
            if (!onlyFolders) await refreshFolderCount(client, account.id, folder.path)
            const result = await syncMailbox(client, folder.path)
            if ('skipped' in result) skipped = true
            else processed += result.processed
          } catch (error) {
            failures.push(`${folder.path}: ${safeError(error)}`)
            await db()
              .prepare('UPDATE mailboxes SET error=? WHERE path=? AND mail_account_id=?')
              .run(safeError(error), folder.path, account.id)
            if (!client.usable) throw error
          }
          await db().prepare('UPDATE sync_runs SET processed=? WHERE id=?').run(processed, runId)
        }
        const error = failures.join('; ') || null
        if (error && failures.length === folders.length) throw new Error(error)
        await finishSyncRun(runId, 'mail', error ? 'partial' : 'success', processed, error)
        return { processed, failures: failures.length, skipped }
      } catch (error) {
        const message = safeError(error)
        await finishSyncRun(runId, 'mail', 'error', processed, message)
        return { processed, error: message }
      } finally {
        if (client) await client.logout().catch(() => client?.close())
      }
    },
    runId,
  )
}
