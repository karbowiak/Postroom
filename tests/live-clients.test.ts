import { describe, expect, it } from 'vitest'
import { createLiveClients } from '../server/lib/live-clients'

type Client = { peer: { id: string }; accountId: string; sessionHash: string }
const client = (id: string, accountId: string, sessionHash = accountId): Client => ({
  peer: { id },
  accountId,
  sessionHash,
})

describe('Live connection membership', () => {
  it('keeps account and session groups independent and removes empty groups', () => {
    const clients = createLiveClients<Client>()
    const a = client('a', 'alice', 'alice-session')
    const b = client('b', 'bob')
    const tab = client('tab', 'alice', 'alice-session')
    for (const entry of [a, b, tab]) expect(clients.add(entry)).toBe(true)
    expect(clients.account('alice')).toEqual([a, tab])
    expect(clients.session('alice-session')).toEqual([a, tab])
    expect(clients.account('unknown')).toEqual([])
    clients.account('alice').pop()
    expect(clients.account('alice')).toEqual([a, tab])
    expect(clients.remove(a.peer)).toBe(a)
    expect(clients.remove(tab.peer)).toBe(tab)
    expect(clients.accounts()).toEqual(['bob'])
    expect(clients.session('alice-session')).toEqual([])
    expect(clients.values()).toEqual([b])
  })

  it('rejects duplicate IDs and stale callbacks after an ID is reused', () => {
    const clients = createLiveClients<Client>()
    const old = client('same-id', 'alice')
    const replacement = client('same-id', 'bob')
    expect(clients.add(old)).toBe(true)
    expect(clients.add(replacement)).toBe(false)
    expect(clients.remove(old.peer)).toBe(old)
    expect(clients.add(replacement)).toBe(true)
    expect(clients.get(old.peer)).toBeUndefined()
    expect(clients.remove(old.peer)).toBeUndefined()
    expect(clients.has(old)).toBe(false)
    expect(clients.get(replacement.peer)).toBe(replacement)
    expect(clients.has(replacement)).toBe(true)
    expect(clients.accounts()).toEqual(['bob'])
  })

  it('does not register a peer closed while its authentication was pending', () => {
    const clients = createLiveClients<Client>()
    const pending = client('pending', 'alice')
    expect(clients.remove(pending.peer)).toBeUndefined()
    expect(clients.add(pending)).toBe(false)
    expect(clients.values()).toEqual([])
    expect(clients.accounts()).toEqual([])
  })
})
