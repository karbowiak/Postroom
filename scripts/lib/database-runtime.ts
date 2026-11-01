import { initializePostgres, closePostgres } from '../../server/lib/postgres'
import { initializeAccounts } from '../../server/lib/accounts'

export async function initializeScriptDatabase() {
  await initializePostgres()
  await initializeAccounts()
}

export { closePostgres }

// Bun supports authenticated client handshakes; lib.dom's constructor does not.
export function authenticatedSocket(url: string, options: Bun.WebSocketOptions) {
  const Client = WebSocket as unknown as {
    new (url: string, options: Bun.WebSocketOptions): WebSocket
  }
  return new Client(url, options)
}
