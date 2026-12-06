import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { authDb, digest } from '../server/lib/accounts'
import { createTestAccount } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, transaction } from '../server/lib/db'
import { postgres } from '../server/lib/postgres'
import { publishEvent } from '../server/lib/events'
import { socketOpen, socketMessage, socketClose, stopSocketHub } from '../server/lib/live-socket'
import type { LiveMessage } from '../shared/live'

const account = async (name: string) =>
  createTestAccount({
    host: 'mail.example.test',
    port: 993,
    user: `${name}-${randomUUID()}@example.test`,
    password: '',
  })
async function createPeer(accountId: string, peerId = randomUUID()) {
  const token = randomUUID()
  const hash = digest(token)
  await authDb()
    .prepare('INSERT INTO sessions(token_hash,account_id,email,expires_at) VALUES(?,?,?,?)')
    .run(hash, accountId, 'fixture@example.test', Date.now() + 300000)
  const frames: LiveMessage[] = []
  const closed: number[] = []
  const peer = {
    id: peerId,
    request: new Request('http://localhost:3010/live', {
      headers: { Origin: 'http://localhost:3010', Cookie: `imapmcp_session=${token}` },
    }),
    context: {},
    send: (message: LiveMessage) => {
      frames.push(message)
    },
    close: (code?: number) => {
      closed.push(code!)
    },
  }
  return { peer, frames, closed, hash }
}
async function connect(accountId: string, peerId = randomUUID()) {
  const connection = await createPeer(accountId, peerId)
  const { peer, frames } = connection
  await socketOpen(peer)
  await vi.waitFor(() => expect(frames.some(frame => frame.type === 'events' && frame.status)).toBe(true), {
    timeout: 10000,
  })
  frames.length = 0
  return connection
}
const eventIds = (frames: LiveMessage[]) =>
  frames.flatMap(frame => (frame.type === 'events' ? frame.events.map(event => event.id) : []))
afterEach(async () => {
  await stopSocketHub()
  vi.restoreAllMocks()
})

describe('Private PostgreSQL-driven live delivery', () => {
  it('fans out a burst to one account among 200 authenticated clients without waking other accounts', async () => {
    const accounts = await Promise.all(Array.from({ length: 100 }, (_, i) => account('load-' + i)))
    const connections = await Promise.all(accounts.flatMap(row => [connect(row.id), connect(row.id)]))
    // Let connection-bootstrap snapshots settle before measuring an unrelated account's burst.
    await new Promise(resolve => setTimeout(resolve, 200))
    for (const connection of connections) connection.frames.length = 0
    const started = performance.now()
    const ids = await withAccount(accounts[0]!.id, () =>
      transaction(async () => {
        const ids: number[] = []
        for (let i = 0; i < 40; i++) ids.push(await publishEvent('tags', { marker: 'private-burst-' + i }))
        return ids
      }),
    )
    await vi.waitFor(
      () => {
        expect(eventIds(connections[0]!.frames)).toEqual(ids)
        expect(eventIds(connections[1]!.frames)).toEqual(ids)
      },
      { timeout: 5000 },
    )
    expect(connections.slice(2).flatMap(connection => connection.frames)).toEqual([])
    console.log(
      JSON.stringify({
        accounts: accounts.length,
        authenticatedClients: connections.length,
        burstEvents: ids.length,
        recipientClients: 2,
        deliveryMs: Math.round(performance.now() - started),
      }),
    )
  }, 30000)

  it('delivers only committed account events and snapshots, without invalidating another user', async () => {
    const alice = await account('alice')
    const bob = await account('bob')
    const a = await connect(alice.id)
    const b = await connect(bob.id)
    const id = await withAccount(alice.id, () => publishEvent('tags', { marker: 'alice-only' }))
    await vi.waitFor(() => expect(eventIds(a.frames)).toContain(id))
    expect(b.frames).toEqual([])
    for (const frame of a.frames) {
      if (frame.type === 'events') {
        expect(frame.accountId).toBe(alice.id)
        expect(frame.status?.account.id).toBe(alice.id)
      }
    }
    await expect(
      withAccount(alice.id, () =>
        transaction(async () => {
          await publishEvent('mail', { marker: 'rolled-back' })
          throw Error('rollback fixture')
        }),
      ),
    ).rejects.toThrow('rollback fixture')
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(JSON.stringify(a.frames)).not.toContain('rolled-back')
  })

  it('does not lose a lower event ID that commits after a higher ID', async () => {
    const alice = await account('late-commit')
    const a = await connect(alice.id)
    let release!: () => void
    let allocated!: () => void
    let low = 0
    const ready = new Promise<void>(resolve => {
      allocated = resolve
    })
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    const pending = withAccount(alice.id, () =>
      transaction(async () => {
        low = await publishEvent('tags', { marker: 'late' })
        allocated()
        await held
      }),
    )
    await ready
    try {
      expect(eventIds(a.frames)).not.toContain(low)
      const high = await withAccount(alice.id, () => publishEvent('tags', { marker: 'early' }))
      expect(high).toBeGreaterThan(low)
      await vi.waitFor(() => expect(eventIds(a.frames)).toContain(high))
    } finally {
      release()
      await pending
    }
    await vi.waitFor(() => expect(eventIds(a.frames)).toContain(low))
  })

  it('performs no idle event/session polling and promptly closes a revoked session', async () => {
    const alice = await account('idle')
    const a = await connect(alice.id)
    const app = vi.spyOn(db(), 'prepare')
    const registry = vi.spyOn(authDb(), 'prepare')
    await new Promise(resolve => setTimeout(resolve, 1100))
    expect(app).not.toHaveBeenCalled()
    expect(registry).not.toHaveBeenCalled()
    await authDb().prepare('DELETE FROM sessions WHERE token_hash=?').run(a.hash)
    await vi.waitFor(() => expect(a.closed).toContain(4401))
  })

  it('restricts subscription data to the subscriber and keeps it scoped to the authenticated account', async () => {
    const alice = await account('subscriber')
    const bob = await account('non-subscriber')
    const a = await connect(alice.id)
    const b = await connect(bob.id)
    const otherTab = await connect(alice.id)
    a.frames.length = 0
    await socketMessage(a.peer, {
      text: () => JSON.stringify({ type: 'subscribe', topics: ['system', 'ai-usage'], accountId: bob.id }),
    })
    await vi.waitFor(() =>
      expect(a.frames.some(frame => frame.type === 'events' && frame.system && frame.usage)).toBe(true),
    )
    expect(b.frames).toEqual([])
    const frame = a.frames.find(frame => frame.type === 'events' && frame.system)
    expect(frame && 'accountId' in frame && frame.accountId).toBe(alice.id)
    expect(otherTab.frames).toEqual([])
    await socketMessage(a.peer, {
      text: () => JSON.stringify({ type: 'subscribe', topics: ['arbitrary-private-topic'] }),
    })
    expect(a.closed).toContain(4400)
  })

  it('reconciles after the database listener reconnects', async () => {
    const alice = await account('reconnect')
    const a = await connect(alice.id)
    await postgres()`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid() AND query LIKE 'LISTEN%'`
    await vi.waitFor(
      () =>
        expect(a.frames.some(frame => frame.type === 'resync' && frame.status?.account.id === alice.id)).toBe(
          true,
        ),
      { timeout: 5000 },
    )
  })

  it('ignores late messages and close callbacks from a retired connection', async () => {
    const alice = await account('retired-peer')
    const bob = await account('replacement-peer')
    const old = await connect(alice.id)
    await socketClose(old.peer)
    const current = await connect(bob.id, old.peer.id)
    await socketMessage(old.peer, { text: () => '{"type":"subscribe","topics":["system"]}' })
    await socketClose(old.peer)
    const id = await withAccount(bob.id, () => publishEvent('tags', { marker: 'replacement-only' }))
    await vi.waitFor(() => expect(eventIds(current.frames)).toContain(id))
    expect(old.frames).toEqual([])
    expect(current.closed).toEqual([])
    expect(current.frames.some(frame => frame.type === 'events' && frame.system)).toBe(false)
  })

  it('does not retain a connection closed before asynchronous authentication completes', async () => {
    const alice = await account('pending-open')
    const connection = await createPeer(alice.id)
    const opening = socketOpen(connection.peer)
    await socketClose(connection.peer)
    await opening
    await withAccount(alice.id, () => publishEvent('tags', { marker: 'closed-before-open' }))
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(connection.frames).toEqual([])
    expect(connection.closed).toContain(1011)
  })
})
