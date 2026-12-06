import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { accountContext, withAccount } from '../server/lib/account-context'
import { currentMailAccount } from '../server/lib/mail-accounts'
import { authDb } from '../server/lib/accounts'
import { withVerificationContext } from '../scripts/lib/verification-context'

// Nothing listens here, so requests and MCP connections fail at once.
const base = 'http://127.0.0.1:1'
const exists = async (id: string) =>
  !!(await authDb().prepare('SELECT 1 AS found FROM accounts WHERE id=?').get(id))
afterEach(() => {
  vi.restoreAllMocks()
})

describe('verification context', () => {
  it('keeps the supplied mailbox and restores the enclosing account scope', async () => {
    await withVerificationContext(base, async context => {
      const account = await context.createAccount('scope', {
        host: 'imap.example.test',
        port: 1993,
        password: 'fixture',
      })
      await withAccount('outer', async () => {
        expect(await account.run(currentMailAccount)).toMatchObject({
          host: 'imap.example.test',
          port: 1993,
          password: 'fixture',
        })
        expect(accountContext().accountId).toBe('outer')
        expect(() =>
          account.run(() => {
            throw new Error('test failure')
          }),
        ).toThrow('test failure')
        expect(accountContext().accountId).toBe('outer')
      })
    })
  })

  it('removes the user when the run fails right after creating it', async () => {
    let id = ''
    await expect(
      withVerificationContext(base, async context => {
        id = (await context.createAccount('harness')).id
        throw new Error('verification failed')
      }),
    ).rejects.toThrow('verification failed')
    expect(id).not.toBe('')
    expect(await exists(id)).toBe(false)
  })

  it('finishes account cleanup after PostgreSQL rolls back a deadlocked delete', async () => {
    let id = ''
    await withVerificationContext(base, async context => {
      id = (await context.createAccount('harness')).id
      const prepare = authDb().prepare.bind(authDb())
      vi.spyOn(authDb(), 'prepare').mockImplementationOnce(sql => {
        const statement = prepare(sql)
        vi.spyOn(statement, 'run').mockRejectedValueOnce(
          Object.assign(new Error('deadlock detected'), { errno: '40P01' }),
        )
        return statement
      })
    })
    expect(await exists(id)).toBe(false)
  })

  it('rejects a successful run if a cleanup fails and still removes its account', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let id = ''
    await expect(
      withVerificationContext(base, async context => {
        id = (await context.createAccount('harness')).id
        context.defer(() => {
          throw new Error('cleanup failed')
        })
      }),
    ).rejects.toThrow('Verification cleanup failed')
    expect(await exists(id)).toBe(false)
  })

  it('runs every cleanup and keeps the first failure when the MCP connection and a cleanup fail', async () => {
    const closed = vi.spyOn(Client.prototype, 'close')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    let id = ''
    const cleaned: string[] = []
    await expect(
      withVerificationContext(base, async context => {
        const account = await context.createAccount('harness', { password: 'fixture-mail-password' })
        id = account.id
        context.defer(() => cleaned.push('first'))
        context.defer(() => {
          throw new Error('cleanup failed')
        })
        await context.connectMcp(account, ['mail.read'])
      }),
    ).rejects.not.toThrow('cleanup failed')
    expect(cleaned).toEqual(['first'])
    expect(await exists(id)).toBe(false)
    expect(closed).toHaveBeenCalled()
    expect(logged).toHaveBeenCalled()
  })
})
