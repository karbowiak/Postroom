import type { ImapFlow } from 'imapflow'
import { db, safeError, withLease, hash } from './db'
import { imapClient, syncMail } from './mail'
import { listAccounts, getAccount, credentials } from './accounts'
import { withAccount } from './account-context'
import { publishEvent } from './events'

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
}
const watchers = new Map<string, Watcher>()
const interests = new Map<string, { accountId: string; folder: string }>()
let scan: ReturnType<typeof setInterval> | undefined
let stopping = false
function persist(w: Watcher, state: string, error: string | null = null) {
  withAccount(w.accountId, () => {
    db()
      .prepare(
        `INSERT INTO connection_state(folder,state,connected_at,last_event_at,error,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(folder) DO UPDATE SET state=excluded.state,connected_at=excluded.connected_at,last_event_at=excluded.last_event_at,error=excluded.error,updated_at=excluded.updated_at`,
      )
      .run(w.folder, state, w.connectedAt, w.lastEvent, error, Date.now())
    publishEvent('connection', { folder: w.folder, state })
  })
}
function scheduleSync(w: Watcher) {
  if (w.stopped || w.syncTimer) return
  w.syncTimer = setTimeout(() => {
    w.syncTimer = undefined
    void withAccount(w.accountId, async () => {
      const result = await syncMail([w.folder])
      if ('skipped' in result && result.skipped) scheduleSync(w)
    }).catch(error => persist(w, 'error', safeError(error)))
  }, 300)
  w.syncTimer.unref()
}
async function connect(w: Watcher) {
  if (w.stopped || stopping) return
  try {
    await withAccount(w.accountId, () =>
      withLease(`imap:live:${hash(w.folder)}`, async () => {
        const client = (w.client = imapClient(undefined, undefined, true))
        persist(w, 'connecting')
        let close!: () => void
        const closed = new Promise<void>(resolve => {
          close = resolve
        })
        client.on('close', close)
        client.on('error', error => {
          if (!w.stopped) persist(w, 'reconnecting', safeError(error))
        })
        for (const type of ['exists', 'expunge', 'flags'] as const) {
          client.on(type, () => {
            if (w.stopped) return
            w.lastEvent = new Date().toISOString()
            scheduleSync(w)
            persist(w, 'live')
          })
        }
        const health = setInterval(() => {
          if (client.usable) persist(w, client.idling ? 'live' : 'connected')
        }, 15_000)
        health.unref()
        try {
          await client.connect()
          if (!client.capabilities.has('IDLE')) {
            persist(w, 'polling')
            await client.logout()
            return
          }
          await client.mailboxOpen(w.folder, { readOnly: true })
          w.connectedAt = new Date().toISOString()
          w.attempt = 0
          persist(w, 'connected')
          scheduleSync(w)
          // ImapFlow renews IDLE automatically. Sync uses another connection so EXISTS callbacks never deadlock FETCH.
          void client.idle().catch(error => {
            if (!w.stopped) {
              persist(w, 'reconnecting', safeError(error))
              client.close()
            }
          })
          setTimeout(() => {
            if (!w.stopped && client.usable) persist(w, client.idling ? 'live' : 'connected')
          }, 500).unref()
          await closed
        } finally {
          clearInterval(health)
          client.close()
          w.client = undefined
        }
      }),
    )
  } catch (error) {
    if (!w.stopped) persist(w, 'reconnecting', safeError(error))
  }
  if (!w.stopped && !stopping) {
    persist(w, 'reconnecting')
    w.retry = setTimeout(
      () => void connect(w),
      Math.min(30_000, 1000 * 2 ** Math.min(w.attempt++, 5)) + Math.random() * 300,
    )
    w.retry.unref()
  }
}
function stop(w: Watcher) {
  w.stopped = true
  clearTimeout(w.retry)
  clearTimeout(w.syncTimer)
  w.client?.close()
  persist(w, 'disconnected')
}
export function startAccountLive(accountId: string) {
  if (stopping || !getAccount(accountId)) return
  const desired = new Set([
    'INBOX',
    ...[...interests.values()].filter(row => row.accountId === accountId).map(row => row.folder),
  ])
  for (const [key, w] of watchers) {
    if (w.accountId === accountId && !desired.has(w.folder)) {
      stop(w)
      watchers.delete(key)
    }
  }
  for (const folder of desired) {
    const key = `${accountId}:${folder}`
    if (watchers.has(key)) continue
    const mail = withAccount(accountId, () => credentials().mail)
    if (!mail.host || !mail.password) continue
    const w: Watcher = { accountId, folder, stopped: false, attempt: 0, lastEvent: null, connectedAt: null }
    watchers.set(key, w)
    void connect(w)
  }
}
export function watchFolder(peerId: string, accountId: string, folder: string) {
  const valid = withAccount(accountId, () =>
    db().prepare('SELECT 1 FROM mailboxes WHERE path=? AND selectable=1').get(folder),
  )
  if (!valid) return false
  const others = new Set(
    [...interests.entries()]
      .filter(([id, row]) => id !== peerId && row.accountId === accountId)
      .map(([, row]) => row.folder),
  )
  if (!others.has(folder) && others.size >= 3) return false
  interests.set(peerId, { accountId, folder })
  startAccountLive(accountId)
  return true
}
export function unwatchFolder(peerId: string) {
  const interest = interests.get(peerId)
  interests.delete(peerId)
  if (interest) startAccountLive(interest.accountId)
}
export function startLiveMail() {
  stopping = false
  for (const account of listAccounts()) startAccountLive(account.id)
  scan = setInterval(() => {
    for (const account of listAccounts()) startAccountLive(account.id)
  }, 30_000)
  scan.unref()
}
export function stopLiveMail() {
  stopping = true
  clearInterval(scan)
  for (const w of watchers.values()) stop(w)
  watchers.clear()
  interests.clear()
}
export function liveMailStatus() {
  const rows = db()
    .prepare(
      'SELECT folder,state,connected_at,last_event_at,error,updated_at FROM connection_state ORDER BY folder',
    )
    .all() as {
    folder: string
    state: string
    connected_at: string | null
    last_event_at: string | null
    error: string | null
    updated_at: number
  }[]
  const folders = rows.map(row => ({
    ...row,
    state: Date.now() - row.updated_at > 90_000 ? 'disconnected' : row.state,
  }))
  const inbox = folders.find(row => row.folder.toLowerCase() === 'inbox')
  return {
    state: inbox?.state || 'connecting',
    connected: !!inbox && ['connected', 'live'].includes(inbox.state),
    idling: inbox?.state === 'live',
    folders,
  }
}
