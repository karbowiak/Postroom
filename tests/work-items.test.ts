import { beforeEach, describe, expect, it } from 'vitest'
import { registerAccount } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import {
  cancelWork,
  claimWork,
  enqueueWork,
  failWork,
  finishWork,
  holdWork,
  retryWork,
  workCounts,
  workDue,
} from '../server/lib/work-items'
import { workOverview } from '../server/lib/work-overview'

const user = await registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'work-items@example.test',
  password: 'secret',
})
const asUser = <T>(work: () => Promise<T>) => withAccount(user.id, work)
beforeEach(() => asUser(async () => void (await db().exec('DELETE FROM work_items; DELETE FROM mailboxes;'))))

describe('Work items', () => {
  it('applies each kind’s retry and lease policy in a mixed batch, without touching a newer lease', async () =>
    asUser(async () => {
      await enqueueWork('embed', [{ key: 'embedding' }])
      await enqueueWork('classify', [{ key: 'classification' }])
      await db().prepare('UPDATE work_items SET attempts=2').run()
      const [embedding] = await claimWork('embed', 1)
      const [classification] = await claimWork('classify', 1)
      const items = [embedding!, classification!]
      const before = Date.now()
      await holdWork(items)
      const leases = await db()
        .prepare('SELECT kind,lease_until FROM work_items ORDER BY kind')
        .all<{ kind: string; lease_until: number }>()
      expect(leases[0]!.lease_until).toBeGreaterThanOrEqual(before + 120_000)
      expect(leases[0]!.lease_until).toBeLessThanOrEqual(Date.now() + 120_000)
      expect(leases[1]!.lease_until).toBeGreaterThanOrEqual(before + 300_000)
      await failWork(items, 'Provider unavailable')
      expect(await workCounts('embed')).toMatchObject({ retry: 1, failed: 0 })
      expect(await workCounts('classify')).toMatchObject({ retry: 0, failed: 1 })

      await enqueueWork('embed', [{ key: 'embedding' }], 'always')
      const [replacement] = await claimWork('embed', 1)
      await failWork([embedding!], 'Stale failure', true)
      await holdWork([embedding!])
      expect(await finishWork([replacement!])).toEqual([replacement!.id])
    }))
  it('queues each item once, and starts it over only when asked', async () =>
    asUser(async () => {
      expect(await enqueueWork('mirror', [{ key: '1:a', ref: 1, subject: 'a' }])).toBe(1)
      expect(await enqueueWork('mirror', [{ key: '1:a', ref: 1, subject: 'a' }])).toBe(0)
      const [item] = await claimWork('mirror', 5)
      // A label changed again while it was being written is written again, and the old lease no longer counts.
      expect(await enqueueWork('mirror', [{ key: '1:a', ref: 1, subject: 'a' }], 'always')).toBe(1)
      expect(await finishWork([item!])).toEqual([])
      expect((await workCounts('mirror')).queued).toBe(1)
      // `stopped` only revives failed or cancelled items.
      expect(await enqueueWork('mirror', [{ key: '1:a', ref: 1, subject: 'a' }], 'stopped')).toBe(0)
    }))

  it('claims each item once, retries with back-off, then fails for good and can be retried', async () =>
    asUser(async () => {
      await enqueueWork('classify', [{ key: 'r:x', scope: 'r', subject: 'x' }])
      const [first] = await claimWork('classify', 1)
      expect(await claimWork('classify', 1)).toEqual([])
      await failWork([first!], 'model timed out')
      expect((await workCounts('classify')).retry).toBe(1)
      expect(await workDue('classify')).toBe(false)
      // Out of attempts (three for tagging): the item fails and stays failed.
      for (let attempt = 2; attempt <= 3; attempt++) {
        await db().prepare("UPDATE work_items SET available_at=0 WHERE kind='classify'").run()
        const [again] = await claimWork('classify', 1)
        expect(again!.attempts).toBe(attempt)
        await failWork([again!], 'model timed out')
      }
      expect((await workCounts('classify')).failed).toBe(1)
      expect(await retryWork('classify')).toBe(1)
      expect(await workDue('classify')).toBe(true)
    }))

  it('recovers items whose worker vanished, and cancels work that no longer applies', async () =>
    asUser(async () => {
      await enqueueWork('notify', [
        { key: 'a:1', subject: 'a', detail: '1' },
        { key: 'b:1', subject: 'b', detail: '1' },
      ])
      const held = await claimWork('notify', 2)
      await db().prepare('UPDATE work_items SET lease_until=0').run()
      expect(await workDue('notify')).toBe(true)
      expect((await claimWork('notify', 2)).map(item => item.attempts)).toEqual([2, 2])
      // The first holder lost its lease and can no longer finish the work.
      expect(await finishWork(held)).toEqual([])
      expect(await cancelWork('notify', 'subject=?', ['a'], 'Read elsewhere')).toBe(1)
      expect(await workCounts('notify')).toMatchObject({ running: 1, cancelled: 1 })
    }))

  it('shows each kind in Activity, naming the message and label behind a failure', async () =>
    asUser(async () => {
      const box = Number(
        (await db().prepare("INSERT INTO mailboxes(path,name) VALUES('INBOX','INBOX')").run())
          .lastInsertRowid,
      )
      const message = Number(
        (
          await db()
            .prepare(
              "INSERT INTO messages(mailbox_id,uid,subject,date,flags,content_hash,indexed_at,message_id) VALUES(?,1,'Quarterly report','2026-11-01','[]',?,'now','<q@example.test>')",
            )
            .run(box, hash('report'))
        ).lastInsertRowid,
      )
      const { identity } = await db()
        .prepare('SELECT identity FROM messages WHERE id=?')
        .one<{ identity: string }>(message)
      const tag = Number(
        (await db().prepare("INSERT INTO mail_tags(name,color) VALUES('Mirror test','amber')").run())
          .lastInsertRowid,
      )
      await enqueueWork('mirror', [{ key: `${tag}:${identity}`, ref: tag, subject: identity }])
      const [item] = await claimWork('mirror', 1)
      await failWork([item!], 'The server rejected this label.', true)
      const overview = await workOverview()
      expect(overview.map(entry => entry.kind)).toEqual(['embed', 'classify', 'mirror', 'notify'])
      expect(overview.find(entry => entry.kind === 'mirror')).toMatchObject({
        counts: { failed: 1, waiting: 0 },
        problems: [
          {
            state: 'failed',
            title: 'Quarterly report',
            label: 'Mirror test',
            error: 'The server rejected this label.',
            retryAt: null,
          },
        ],
      })
    }))
})
