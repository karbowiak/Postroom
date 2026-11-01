import { beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { db, withLease } from '../server/lib/db'
import { syncRunHistory, recoverSyncRuns } from '../server/lib/sync-runs'
import { syncMail } from '../server/lib/mail'
const inspect = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('imapflow', () => ({
  ImapFlow: class {
    on() {}
    async connect() {
      await inspect.connect()
    }
    async list() {
      return []
    }
    async logout() {}
    close() {}
  },
}))
beforeEach(async () => {
  inspect.connect.mockReset()
  await db().exec('DELETE FROM sync_runs; DELETE FROM leases')
})
async function run(id: string) {
  await db()
    .prepare("INSERT INTO sync_runs(id,source,status,started_at) VALUES(?,'mail','running',?)")
    .run(id, new Date().toISOString())
}
describe('Sync worker liveness', () => {
  it('ignores an orphan even while a newer sync has an active lease, and keeps the live run', async () => {
    const stale = randomUUID()
    const live = randomUUID()
    await run(stale)
    await withLease(
      'sync:mail',
      async () => {
        await run(live)
        const runs = await syncRunHistory()
        expect(runs.find(row => row.id === stale)?.status).toBe('interrupted')
        expect(runs.find(row => row.id === live)?.status).toBe('running')
        expect((await recoverSyncRuns()).changes).toBe(1)
        expect(
          (await db().prepare('SELECT status FROM sync_runs WHERE id=?').one<{ status: string }>(live))
            .status,
        ).toBe('running')
      },
      live,
    )
    expect((await syncRunHistory()).some(row => row.status === 'running')).toBe(false)
  })
  it('stops showing a run as active when its lease expires, without mutating history on a read', async () => {
    const id = randomUUID()
    await run(id)
    await db()
      .prepare('INSERT INTO leases(name,owner,expires_at) VALUES(?,?,?)')
      .run('sync:mail', id, Date.now() - 1)
    expect((await syncRunHistory())[0]?.status).toBe('interrupted')
    expect(
      (await db().prepare('SELECT status FROM sync_runs WHERE id=?').one<{ status: string }>(id)).status,
    ).toBe('running')
    await recoverSyncRuns()
    expect(await db().prepare('SELECT status,finished_at FROM sync_runs WHERE id=?').get(id)).toMatchObject({
      status: 'interrupted',
      finished_at: expect.any(String),
    })
  })
  it('binds both full and targeted IMAP syncs to their owning lease', async () => {
    inspect.connect.mockImplementation(async () => {
      const running = (await syncRunHistory()).filter(row => row.status === 'running')
      expect(running).toHaveLength(1)
      expect(await db().prepare('SELECT name FROM leases WHERE owner=?').get(running[0]!.id)).toBeTruthy()
    })
    await syncMail()
    await syncMail(['INBOX'])
    expect(inspect.connect).toHaveBeenCalledTimes(2)
    expect((await syncRunHistory()).every(row => row.status === 'success')).toBe(true)
  })
})
