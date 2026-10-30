import { allowedOrigin, sessionByToken } from './auth'
import { withAccount } from './account-context'
import { eventCursor, eventsSince } from './events'
import { watchFolder, unwatchFolder } from './live-mail'

type Peer = {
  id: string
  request: Pick<Request, 'url' | 'headers'>
  context: Record<string, unknown>
  send: (data: any) => unknown
  close: (code?: number, reason?: string) => unknown
  bufferedAmount?: number
}
type Client = {
  peer: Peer
  accountId: string
  token: string
  cursor: number
  heartbeat: number
  window: number
  messages: number
}
const clients = new Map<string, Client>()
let timer: ReturnType<typeof setInterval> | undefined
export function socketIdentity(request: Pick<Request, 'url' | 'headers'>) {
  if (!allowedOrigin(request.headers.get('origin'))) return { status: 403 as const }
  const token = request.headers.get('cookie')?.match(/(?:^|;\s*)imapmcp_session=([^;]+)/)?.[1]
  const identity = token ? sessionByToken(token) : undefined
  if (!identity || !token) return { status: 401 as const }
  if ([...clients.values()].filter(client => client.accountId === identity.account_id).length >= 10) {
    return { status: 429 as const }
  }
  return { status: 200 as const, accountId: identity.account_id, token }
}
export function socketOpen(peer: Peer) {
  const identity = socketIdentity(peer.request)
  if (identity.status !== 200) {
    peer.close(4401, 'Authentication required')
    return
  }
  const cursor = withAccount(identity.accountId!, eventCursor)
  clients.set(peer.id, {
    peer,
    accountId: identity.accountId!,
    token: identity.token!,
    cursor,
    heartbeat: Date.now(),
    window: Date.now(),
    messages: 0,
  })
  peer.send({ type: 'ready', cursor })
}
export function socketMessage(peer: Peer, message: { text: () => string }) {
  const client = clients.get(peer.id)
  if (!client || sessionByToken(client.token)?.account_id !== client.accountId) {
    peer.close(4401, 'Session expired')
    return
  }
  if (Date.now() - client.window > 60_000) {
    client.window = Date.now()
    client.messages = 0
  }
  const text = message.text()
  if (text.length > 1024 || ++client.messages > 120) {
    peer.close(4408, 'Message limit exceeded')
    return
  }
  let input: any
  try {
    input = JSON.parse(text)
  } catch {
    peer.close(4400, 'Invalid message')
    return
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    peer.close(4400, 'Invalid message')
    return
  }
  if (input.type === 'ping') {
    peer.send({ type: 'pong' })
    return
  }
  if (input.type === 'watch' && typeof input.folder === 'string' && input.folder.length <= 500) {
    if (!watchFolder(peer.id, client.accountId, input.folder)) {
      peer.send({ type: 'watch-unavailable', folder: input.folder })
    }
    return
  }
  peer.close(4400, 'Unsupported message')
}
export function socketClose(peer: Peer) {
  clients.delete(peer.id)
  unwatchFolder(peer.id)
}
export function startSocketHub() {
  timer = setInterval(() => {
    for (const client of clients.values()) {
      if (sessionByToken(client.token)?.account_id !== client.accountId) {
        client.peer.close(4401, 'Session expired')
        socketClose(client.peer)
        continue
      }
      if ((client.peer.bufferedAmount || 0) > 1024 * 1024) {
        client.peer.close(1013, 'Client is too slow')
        socketClose(client.peer)
        continue
      }
      try {
        withAccount(client.accountId, () => {
          const events = eventsSince(client.cursor)
          if (events.length) {
            client.cursor = events.at(-1)!.id
            client.peer.send({ type: 'events', cursor: client.cursor, events })
          }
          if (Date.now() - client.heartbeat > 20_000) {
            client.heartbeat = Date.now()
            client.peer.send({ type: 'heartbeat', cursor: client.cursor })
          }
        })
      } catch {
        client.peer.close(1011, 'Live updates unavailable')
        socketClose(client.peer)
      }
    }
  }, 500)
  timer.unref()
}
export function stopSocketHub() {
  clearInterval(timer)
  for (const { peer } of clients.values()) peer.close(1012, 'Server restarting')
  clients.clear()
}
