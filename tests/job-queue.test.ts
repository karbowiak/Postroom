import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registryDatabase } from '../server/lib/postgres'
import { listAccounts } from '../server/lib/accounts'
import { accountContext } from '../server/lib/account-context'
import {
  accountQueue,
  claimJobs,
  defineJob,
  enqueue,
  lastFinished,
  pruneJobs,
  recoverExpiredJobs,
  RetryLater,
  runJob,
} from '../server/lib/job-queue'
import { scheduleDueJobs } from '../server/lib/background-jobs'

const q = () => registryDatabase
const state = async (id: number) =>
  await q()
    .prepare('SELECT state,attempts,error,run_at FROM queue.jobs WHERE id=?')
    .one<{ state: string; attempts: number; error: string | null; run_at: number }>(id)
const calls = { ok: vi.fn(), fail: vi.fn(), later: vi.fn() }
defineJob('test:ok', { run: async payload => calls.ok(payload, accountContext().accountId) })
defineJob('test:fail', {
  maxAttempts: 2,
  backoffMs: () => 1_000,
  run: async () => {
    calls.fail()
    throw new Error('boom')
  },
})
defineJob('test:later', {
  run: async () => {
    calls.later()
    throw new RetryLater(5_000)
  },
})
const names = ['test:ok', 'test:fail', 'test:later']
let account: string

beforeEach(async () => {
  await q().exec('DELETE FROM queue.jobs')
  for (const call of Object.values(calls)) call.mockReset()
  account = (await listAccounts())[0]!.id
})

describe('job queue', () => {
  it('keeps one waiting copy per key and the sooner run time', async () => {
    const later = Date.now() + 60_000
    const first = await enqueue('test:ok', { singletonKey: 'k', runAt: later })
    const second = await enqueue('test:ok', { singletonKey: 'k', runAt: later - 30_000 })
    expect(second).toBe(first)
    expect((await state(first!)).run_at).toBe(later - 30_000)
    expect(await enqueue('test:ok', { singletonKey: 'other' })).not.toBe(first)
  })

  it('runs a job in its account context and records it as done', async () => {
    const id = await enqueue('test:ok', { accountId: account, payload: { folder: 'INBOX' } })
    const [job] = await claimJobs(5, 'w1', names)
    expect(job!.id).toBe(id)
    await runJob(job!)
    expect(calls.ok).toHaveBeenCalledWith({ folder: 'INBOX' }, account)
    expect((await state(id!)).state).toBe('done')
  })

  it('never runs two copies of a singleton at once, but keeps the follow-up', async () => {
    await enqueue('test:ok', { singletonKey: 'sync' })
    const [running] = await claimJobs(5, 'w1', names)
    const follow = await enqueue('test:ok', { singletonKey: 'sync' })
    expect(follow).not.toBe(running!.id)
    expect(await claimJobs(5, 'w2', names)).toEqual([])
    await runJob(running!)
    const [next] = await claimJobs(5, 'w2', names)
    expect(next!.id).toBe(follow)
  })

  it('retries with backoff and fails once out of attempts', async () => {
    const id = await enqueue('test:fail', { maxAttempts: 2 })
    await runJob((await claimJobs(1, 'w1', names))[0]!)
    const retry = await state(id!)
    expect(retry).toMatchObject({ state: 'queued', attempts: 1, error: 'boom' })
    expect(retry.run_at).toBeGreaterThan(Date.now())
    expect(await claimJobs(1, 'w1', names)).toEqual([])
    await q().prepare('UPDATE queue.jobs SET run_at=0 WHERE id=?').run(id!)
    await runJob((await claimJobs(1, 'w1', names))[0]!)
    expect(await state(id!)).toMatchObject({ state: 'failed', attempts: 2 })
    expect(calls.fail).toHaveBeenCalledTimes(2)
  })

  it('does not spend an attempt when a job asks to retry later', async () => {
    const id = await enqueue('test:later')
    await runJob((await claimJobs(1, 'w1', names))[0]!)
    expect(await state(id!)).toMatchObject({ state: 'queued', attempts: 0 })
  })

  it('caps running jobs per account', async () => {
    for (let i = 0; i < 4; i++) await enqueue('test:ok', { accountId: account })
    await enqueue('test:ok', { accountId: null })
    const claimed = await claimJobs(10, 'w1', names, 2)
    expect(claimed.filter(job => job.account_id === account)).toHaveLength(2)
    expect(claimed.filter(job => job.account_id === null)).toHaveLength(1)
  })

  it('recovers jobs whose worker died, folding into a newer waiting copy', async () => {
    const lone = await enqueue('test:ok', { singletonKey: 'a' })
    const covered = await enqueue('test:ok', { singletonKey: 'b' })
    await claimJobs(5, 'dead', names)
    const newer = await enqueue('test:ok', { singletonKey: 'b' })
    await q().prepare("UPDATE queue.jobs SET locked_until=1 WHERE state='running'").run()
    expect(await recoverExpiredJobs()).toBe(2)
    expect((await state(lone!)).state).toBe('queued')
    expect((await state(covered!)).state).toBe('cancelled')
    expect((await state(newer!)).state).toBe('queued')
  })

  it('prunes old history but keeps recent runs for schedules', async () => {
    const old = await enqueue('test:ok', { singletonKey: 'old' })
    const recent = await enqueue('test:ok', { singletonKey: 'recent' })
    await q()
      .prepare("UPDATE queue.jobs SET state='done',finished_at=? WHERE id=?")
      .run(Date.now() - 8 * 86_400_000, old!)
    await q().prepare("UPDATE queue.jobs SET state='done',finished_at=? WHERE id=?").run(Date.now(), recent!)
    expect(await pruneJobs()).toBe(1)
    expect(await lastFinished('recent')).toBeGreaterThan(Date.now() - 10_000)
    expect(await lastFinished('old')).toBeNull()
  })
})

describe('account queue summary', () => {
  it('shows only this account, with totals, the last run and what is next', async () => {
    const done = await enqueue('test:ok', { accountId: account, payload: {} })
    await runJob((await claimJobs(1, 'w1', names))[0]!)
    await q().prepare('UPDATE queue.jobs SET result=\'{"processed":12}\'::jsonb WHERE id=?').run(done!)
    const failed = await enqueue('test:fail', { accountId: account, maxAttempts: 1 })
    await runJob((await claimJobs(1, 'w1', names))[0]!)
    await enqueue('test:ok', { accountId: account, singletonKey: 'next', runAt: Date.now() + 60_000 })
    await enqueue('test:ok', { accountId: null })
    const summary = await accountQueue(account)
    expect(summary.totals).toEqual({ queued: 1, running: 0, done: 1, failed: 1 })
    expect(summary.active).toHaveLength(1)
    expect(summary.recent.map(row => row.id)).toEqual([failed, done])
    expect(summary.recent.find(row => row.id === done)!.processed).toBe(12)
    const ok = summary.jobs.find(job => job.name === 'test:ok')!
    expect(ok.nextRunAt).toBeGreaterThan(Date.now())
    expect(ok.last).toMatchObject({ state: 'done', error: null })
    expect(summary.jobs.find(job => job.name === 'test:fail')!.last).toMatchObject({
      state: 'failed',
      error: 'boom',
    })
  })
})

describe('scheduler', () => {
  it('queues due work once and not again while it waits or after a recent run', async () => {
    const first = await scheduleDueJobs()
    expect(first.queued).toContainEqual({ accountId: account, name: 'mail:sync' })
    expect((await scheduleDueJobs()).queued).not.toContainEqual({ accountId: account, name: 'mail:sync' })
    await q()
      .prepare("UPDATE queue.jobs SET state='done',finished_at=? WHERE name='mail:sync'")
      .run(Date.now())
    expect((await scheduleDueJobs()).queued).not.toContainEqual({ accountId: account, name: 'mail:sync' })
    await q()
      .prepare("UPDATE queue.jobs SET finished_at=? WHERE name='mail:sync'")
      .run(Date.now() - 6 * 60_000)
    expect((await scheduleDueJobs()).queued).toContainEqual({ accountId: account, name: 'mail:sync' })
  })
})
