import { describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { db } from '../server/lib/db'
import { createTestAccount } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { postgresInfo } from '../server/lib/postgres-info'
import { accountStorage } from '../server/lib/account-storage'
import { databaseActivity, trackDatabaseCall } from '../server/lib/database-activity'

describe('Account database diagnostics', () => {
  it('counts only the account calls and failures, with concurrent work visible', async () => {
    const alice = randomUUID()
    const bob = randomUUID()
    let finish!: () => void
    const pending = trackDatabaseCall(
      alice,
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        }),
    )
    expect(databaseActivity(alice)).toMatchObject({ active: 1, calls: 0, peak: 1 })
    await trackDatabaseCall(bob, async () => 1)
    finish()
    await pending
    await expect(
      trackDatabaseCall(alice, async () => {
        throw Error('fixture')
      }),
    ).rejects.toThrow('fixture')
    expect(databaseActivity(alice)).toMatchObject({ active: 0, calls: 2, failed: 1 })
    expect(databaseActivity(bob)).toMatchObject({ active: 0, calls: 1, failed: 0 })
    expect(databaseActivity(alice).meanTimeMs).toBeGreaterThanOrEqual(0)
  })
  it('includes actual scoped database calls without capturing SQL or parameters', async () => {
    const marker = 'private-' + randomUUID()
    await db().prepare('SELECT ?::text AS marker').get(marker)
    const { postgres, storage } = await postgresInfo()
    expect(postgres.driver).toBe('Bun.SQL')
    expect(postgres.version).toMatch(/^18\./)
    expect(postgres.activity.calls).toBeGreaterThan(0)
    expect(postgres.extensions).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'vector' })]))
    expect(storage.estimated).toBe(true)
    expect(storage.database).toBe(storage.data + storage.indexes + storage.registry + storage.vectors)
    expect(JSON.stringify({ postgres, storage })).not.toMatch(
      /postgresql:\/\/|pg_stat_activity|queryStats|cacheHitPercent/,
    )
    expect(JSON.stringify({ postgres, storage })).not.toContain(marker)
  })
  it('isolates cached storage estimates and avoids full message-count scans', async () => {
    const account = await createTestAccount({
      host: 'mail.example.test',
      port: 993,
      user: randomUUID() + '@example.test',
      password: 'fixture',
    })
    const prepare = vi.spyOn(db(), 'prepare')
    try {
      await withAccount(account.id, async () => {
        const first = accountStorage()
        const second = accountStorage()
        expect(first).toBe(second)
        const storage = await first
        // An empty account's own small settings/registry never absorb another account's mail/vector pages.
        expect(storage.vectors).toBe(0)
        expect(storage.database).toBeGreaterThan(0)
        const before = prepare.mock.calls.length
        expect(await accountStorage()).toEqual(storage)
        expect(prepare.mock.calls.length).toBe(before)
      })
      const statements = prepare.mock.calls.map(([query]) => query).join('\n')
      expect(statements).toMatch(/\bEXPLAIN\s*\(\s*FORMAT\s+JSON\s*\)/i)
      expect(statements).not.toMatch(/\bANALYZE\b|COUNT\s*\(\s*\*\s*\)|pg_database_size/i)
    } finally {
      prepare.mockRestore()
    }
  })
})
