type Identity = { peer: { id: string }; accountId: string; sessionHash: string }

/** Indexed membership keeps account/session fan-out independent of the total connection count. */
export function createLiveClients<T extends Identity>() {
  const peers = new Map<string, T>()
  const closed = new WeakSet<Identity['peer']>()
  const accounts = new Map<string, Set<T>>()
  const sessions = new Map<string, Set<T>>()
  function include(index: Map<string, Set<T>>, key: string, client: T) {
    const group = index.get(key) ?? new Set<T>()
    group.add(client)
    index.set(key, group)
  }
  function exclude(index: Map<string, Set<T>>, key: string, client: T) {
    const group = index.get(key)
    group?.delete(client)
    if (!group?.size) index.delete(key)
  }
  function get(peer: Identity['peer']) {
    const client = peers.get(peer.id)
    return client?.peer === peer ? client : undefined
  }
  return {
    get,
    has: (client: T) => get(client.peer) === client,
    values: () => [...peers.values()],
    account: (id: string) => [...(accounts.get(id) ?? [])],
    session: (hash: string) => [...(sessions.get(hash) ?? [])],
    accounts: () => [...accounts.keys()],
    add(client: T) {
      if (closed.has(client.peer) || peers.has(client.peer.id)) return false
      peers.set(client.peer.id, client)
      include(accounts, client.accountId, client)
      include(sessions, client.sessionHash, client)
      return true
    },
    remove(peer: Identity['peer']) {
      // close can run before an asynchronous open/authentication callback finishes.
      closed.add(peer)
      const client = get(peer)
      if (!client) return
      peers.delete(peer.id)
      exclude(accounts, client.accountId, client)
      exclude(sessions, client.sessionHash, client)
      return client
    },
  }
}
