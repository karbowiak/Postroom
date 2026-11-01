import type { ImapFlow } from 'imapflow'
import { db, safeError, withLease, hash } from './db'
import { imapClient } from './mail'
import { queueFolderSync } from './background-jobs'
import { listAccounts, getAccount, credentials } from './accounts'
import { withAccount } from './account-context'
import { publishEvent } from './events'
import { startPolling } from './polling'
type Watcher = {
  accountId: string
  folder: string
  client?: ImapFlow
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
    folder: string
  }
>()
let stopScan: (() => Promise<void>) | undefined
let stopping = false
async function persist(w: Watcher, state: string, error: string | null = null) {
  try {
    await withAccount(w.accountId, async () => {
      await db()
        .prepare(
          `INSERT INTO connection_state(folder,state,connected_at,last_event_at,error,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(account_id,folder) DO UPDATE SET state=excluded.state,connected_at=excluded.connected_at,last_event_at=excluded.last_event_at,error=excluded.error,updated_at=excluded.updated_at`,
        )
        .run(w.folder, state, w.connectedAt, w.lastEvent, error, Date.now())
      const signature = JSON.stringify([state, error, w.connectedAt])
      if (signature !== w.notified) {
        await publishEvent('connection', { folder: w.folder, state })
        w.notified = signature
      }
    })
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
    void queueFolderSync(w.accountId, [w.folder]).catch(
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
        await withLease(`imap:live:${hash(w.folder)}`, async () => {
          if (w.stopped || stopping) return
          const client = (w.client = await imapClient(undefined, undefined, true))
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
    )
  } catch (error) {
    if (!w.stopped) await persist(w, 'reconnecting', safeError(error))
  }
  if (!w.stopped && !stopping) {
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
async function stop(w: Watcher) {
  w.stopped = true
  clearTimeout(w.retry)
  clearTimeout(w.syncTimer)
  w.client?.close()
  await w.connection
  await persist(w, 'disconnected')
}
export async function startAccountLive(accountId: string) {
  if (stopping || !(await getAccount(accountId))) return
  const desired = new Set([
    'INBOX',
    ...[...interests.values()].filter(row => row.accountId === accountId).map(row => row.folder),
  ])
  for (const [key, w] of watchers) {
    if (w.accountId === accountId && !desired.has(w.folder)) {
      await stop(w)
      watchers.delete(key)
    }
  }
  for (const folder of desired) {
    const key = `${accountId}:${folder}`
    if (watchers.has(key)) continue
    const mail = await withAccount(accountId, async () => (await credentials()).mail)
    if (!mail.host || !mail.password) continue
    const w: Watcher = { accountId, folder, stopped: false, attempt: 0, lastEvent: null, connectedAt: null }
    watchers.set(key, w)
    w.connection = connect(w)
  }
}
export async function watchFolder(peerId: string, accountId: string, folder: string) {
  const valid = await withAccount(
    accountId,
    async () => await db().prepare('SELECT 1 FROM mailboxes WHERE path=? AND selectable=1').get(folder),
  )
  if (!valid) return false
  const others = new Set(
    [...interests.entries()]
      .filter(([id, row]) => id !== peerId && row.accountId === accountId)
      .map(([, row]) => row.folder),
  )
  if (!others.has(folder) && others.size >= 3) return false
  interests.set(peerId, { accountId, folder })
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
  for (const account of await listAccounts()) await startAccountLive(account.id)
  stopScan = startPolling(
    async () => {
      for (const account of await listAccounts()) await startAccountLive(account.id)
    },
    30000,
    error => console.error('[IMAP watchers]', safeError(error)),
  )
}
export async function stopLiveMail() {
  stopping = true
  const stopScanning = stopScan
  stopScan = undefined
  await stopScanning?.()
  for (const w of watchers.values()) await stop(w)
  watchers.clear()
  interests.clear()
}
export async function liveMailStatus() {
  const rows = (await db()
    .prepare(
      'SELECT folder,state,connected_at,last_event_at,error,updated_at FROM connection_state ORDER BY folder',
    )
    .all()) as {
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
