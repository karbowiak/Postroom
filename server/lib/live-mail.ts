import type { ImapFlow } from 'imapflow'
import { db, safeError, transaction, withLease, hash } from './db'
import { imapClient } from './mail'
import { queueFolderSync } from './background-jobs'
import { listAccounts, getAccount } from './accounts'
import { inMailAccountScope, listMailAccounts } from './mail-accounts'
import { withAccount } from './account-context'
import { publishEvent } from './events'
import { startPolling } from './polling'
import { reservedTestHost } from './reserved-hosts'
type Watcher = {
  accountId: string
  mailAccountId: number
  folder: string
  client?: ImapFlow
  polling?: boolean
  stopped: boolean
  attempt: number
  retry?: ReturnType<typeof setTimeout>
  syncTimer?: ReturnType<typeof setTimeout>
  lastEvent: string | null
  connectedAt: string | null
  connection?: Promise<void>
  notified?: string
}
const watchers = new Map<string, Watcher>()
const interests = new Map<
  string,
  {
    accountId: string
    mailAccountId: number
    folder: string
  }
>()
let stopScan: (() => Promise<void>) | undefined
let stopping = false
async function persist(w: Watcher, state: string, error: string | null = null) {
  if (w.stopped) return
  try {
    await withAccount(w.accountId, () =>
      transaction(async () => {
        if (w.stopped) return
        const result = await db()
          .prepare(
            `INSERT INTO connection_state(mail_account_id,folder,state,connected_at,last_event_at,error,updated_at) SELECT id,?,?,?,?,?,? FROM mail_accounts WHERE id=? FOR KEY SHARE
      ON CONFLICT(account_id,mail_account_id,folder) DO UPDATE SET state=excluded.state,connected_at=excluded.connected_at,last_event_at=excluded.last_event_at,error=excluded.error,updated_at=excluded.updated_at`,
          )
          .run(w.folder, state, w.connectedAt, w.lastEvent, error, Date.now(), w.mailAccountId)
        if (!result.changes || w.stopped) return
        const signature = JSON.stringify([state, error, w.connectedAt])
        if (signature !== w.notified) {
          await publishEvent('connection', { folder: w.folder, mailAccountId: w.mailAccountId, state })
          w.notified = signature
        }
      }),
    )
  } catch (error) {
    // Status persistence must not take down an otherwise healthy IMAP connection.
    console.error('[IMAP status]', safeError(error))
  }
}
function scheduleSync(w: Watcher) {
  if (w.stopped || w.syncTimer) return
  w.syncTimer = setTimeout(async () => {
    w.syncTimer = undefined
    // The queue retries while a full sync holds the mail lease, so nothing is dropped.
    void queueFolderSync(w.accountId, [w.folder], w.mailAccountId).catch(
      async error => await persist(w, 'error', safeError(error)),
    )
  }, 300)
  w.syncTimer.unref()
}
async function connect(w: Watcher) {
  if (w.stopped || stopping) return
  try {
    await withAccount(
      w.accountId,
      async () =>
        await inMailAccountScope(
          w.mailAccountId,
          async () =>
            await withLease(`imap:live:${w.mailAccountId}:${hash(w.folder)}`, async () => {
              if (w.stopped || stopping) return
              const client = (w.client = await imapClient(true))
              let close!: () => void
              const closed = new Promise<void>(resolve => {
                close = resolve
              })
              client.on('close', close)
              client.on('error', async error => {
                if (!w.stopped) await persist(w, 'reconnecting', safeError(error))
              })
              for (const type of ['exists', 'expunge', 'flags'] as const) {
                client.on(type, async () => {
                  if (w.stopped) return
                  w.lastEvent = new Date().toISOString()
                  scheduleSync(w)
                  await persist(w, 'live')
                })
              }
              const stopHealth = startPolling(
                async () => {
                  if (client.usable) await persist(w, client.idling ? 'live' : 'connected')
                },
                15000,
                error => console.error('[IMAP health]', safeError(error)),
              )
              try {
                await persist(w, 'connecting')
                if (w.stopped || stopping) return
                await client.connect()
                if (w.stopped || stopping) return
                if (!client.capabilities.has('IDLE')) {
                  w.polling = true
                  await persist(w, 'polling')
                  await client.logout()
                  return
                }
                await client.mailboxOpen(w.folder, { readOnly: true })
                w.connectedAt = new Date().toISOString()
                w.attempt = 0
                await persist(w, 'connected')
                scheduleSync(w)
                // ImapFlow renews IDLE automatically. Sync uses another connection so EXISTS callbacks never deadlock FETCH.
                void client.idle().catch(async error => {
                  if (!w.stopped) {
                    await persist(w, 'reconnecting', safeError(error))
                    client.close()
                  }
                })
                setTimeout(async () => {
                  if (!w.stopped && client.usable) await persist(w, client.idling ? 'live' : 'connected')
                }, 500).unref()
                await closed
              } finally {
                await stopHealth()
                client.close()
                w.client = undefined
              }
            }),
        ),
    )
  } catch (error) {
    if (!w.stopped) await persist(w, 'reconnecting', safeError(error))
  }
  if (!w.stopped && !stopping && !w.polling) {
    await persist(w, 'reconnecting')
    w.retry = setTimeout(
      () => {
        w.connection = connect(w)
      },
      Math.min(30000, 1000 * 2 ** Math.min(w.attempt++, 5)) + Math.random() * 300,
    )
    w.retry.unref()
  }
}
async function stop(w: Watcher, disconnected = false) {
  w.stopped = true
  clearTimeout(w.retry)
  clearTimeout(w.syncTimer)
  w.client?.close()
  await w.connection
  if (disconnected) {
    await withAccount(w.accountId, () =>
      db()
        .prepare(
          "UPDATE connection_state SET state='disconnected',updated_at=? WHERE mail_account_id=? AND folder=?",
        )
        .run(Date.now(), w.mailAccountId, w.folder),
    )
  }
}
const scans = new Map<string, symbol>()
export async function stopAccountLive(accountId: string, mailAccountId?: number) {
  scans.delete(accountId)
  const matches = (entry: { accountId: string; mailAccountId: number }) =>
    entry.accountId === accountId && (mailAccountId === undefined || entry.mailAccountId === mailAccountId)
  for (const [key, interest] of interests) if (matches(interest)) interests.delete(key)
  const closing = []
  for (const [key, watcher] of watchers) {
    if (!matches(watcher)) continue
    watchers.delete(key)
    closing.push(stop(watcher))
  }
  await Promise.all(closing)
}
function desiredFolders(accountId: string, mailboxes: { id: number }[]) {
  const desired = new Set<string>()
  for (const mailbox of mailboxes) {
    desired.add(`${mailbox.id}:INBOX`)
    for (const row of interests.values()) {
      if (row.accountId === accountId && row.mailAccountId === mailbox.id) {
        desired.add(`${mailbox.id}:${row.folder}`)
      }
    }
  }
  return desired
}
/** Keeps one IDLE watcher per mail account on its Inbox, plus folders someone is looking at. */
export async function startAccountLive(accountId: string) {
  const scan = Symbol()
  scans.set(accountId, scan)
  try {
    if (stopping || !(await getAccount(accountId))) return
    // Fixture services on reserved test hosts get no IMAP listener.
    const mailboxes = (await withAccount(accountId, async () => await listMailAccounts())).filter(
      account => !reservedTestHost(account.host),
    )
    if (scans.get(accountId) !== scan || stopping) return
    const desired = desiredFolders(accountId, mailboxes)
    for (const [key, w] of watchers) {
      if (w.accountId === accountId && !desired.has(`${w.mailAccountId}:${w.folder}`)) {
        watchers.delete(key)
        await stop(w, true)
      }
    }
    if (scans.get(accountId) !== scan || stopping) return
    const refresh = []
    for (const target of desired) {
      const key = `${accountId}:${target}`
      const existing = watchers.get(key)
      if (existing) {
        if (existing.polling) refresh.push(persist(existing, 'polling'))
        continue
      }
      const separator = target.indexOf(':')
      const w: Watcher = {
        accountId,
        mailAccountId: Number(target.slice(0, separator)),
        folder: target.slice(separator + 1),
        stopped: false,
        attempt: 0,
        lastEvent: null,
        connectedAt: null,
      }
      watchers.set(key, w)
      w.connection = connect(w)
    }
    await Promise.all(refresh)
  } finally {
    if (scans.get(accountId) === scan) scans.delete(accountId)
  }
}
/** Watches a folder someone has open; without a mail account, the first account that has the folder. */
export async function watchFolder(peerId: string, accountId: string, folder: string, mailAccountId?: number) {
  const box = await withAccount(
    accountId,
    async () =>
      await db()
        .prepare(
          `SELECT mail_account_id FROM mailboxes WHERE path=? AND selectable=1 AND mail_account_id IS NOT NULL
        ${mailAccountId ? 'AND mail_account_id=?' : ''} ORDER BY mail_account_id LIMIT 1`,
        )
        .get<{ mail_account_id: number }>(folder, ...(mailAccountId ? [mailAccountId] : [])),
  )
  if (!box) return false
  const others = new Set(
    [...interests.entries()]
      .filter(([id, row]) => id !== peerId && row.accountId === accountId)
      .map(([, row]) => `${row.mailAccountId}:${row.folder}`),
  )
  if (!others.has(`${box.mail_account_id}:${folder}`) && others.size >= 3) return false
  interests.set(peerId, { accountId, mailAccountId: box.mail_account_id, folder })
  await startAccountLive(accountId)
  return true
}
export async function unwatchFolder(peerId: string) {
  const interest = interests.get(peerId)
  interests.delete(peerId)
  if (interest) await startAccountLive(interest.accountId)
}
export async function startLiveMail() {
  if (stopScan) return
  stopping = false
  async function scan() {
    const accounts = await listAccounts()
    const active = new Set(accounts.map(account => account.id))
    for (const user of new Set([...watchers.values()].map(w => w.accountId))) {
      if (!active.has(user)) await stopAccountLive(user)
    }
    for (const account of accounts) await startAccountLive(account.id)
  }
  await scan()
  stopScan = startPolling(scan, 30000, error => console.error('[IMAP watchers]', safeError(error)))
}
export async function stopLiveMail() {
  stopping = true
  const stopScanning = stopScan
  stopScan = undefined
  await stopScanning?.()
  for (const w of watchers.values()) await stop(w, true)
  watchers.clear()
  interests.clear()
}
export async function liveMailStatus() {
  const rows = (await db()
    .prepare(
      'SELECT mail_account_id,folder,state,connected_at,last_event_at,error,updated_at FROM connection_state ORDER BY mail_account_id,folder',
    )
    .all()) as {
    mail_account_id: number
    folder: string
    state: string
    connected_at: string | null
    last_event_at: string | null
    error: string | null
    updated_at: number
  }[]
  const folders = rows.map(row => ({
    ...row,
    state: Date.now() - row.updated_at > 90000 ? 'disconnected' : row.state,
  }))
  const inbox = folders.find(row => row.folder.toLowerCase() === 'inbox')
  return {
    state: inbox?.state || 'connecting',
    connected: !!inbox && ['connected', 'live'].includes(inbox.state),
    idling: inbox?.state === 'live',
    folders,
  }
}
