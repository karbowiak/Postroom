import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { requestEvent } from './helpers/http'
import {
  authDb,
  credentials,
  encryptCredentials,
  decryptCredentials,
  digest,
  forTaskAccounts,
  currentAccount,
} from '../server/lib/accounts'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount, setRequestAccountResolver } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { searchMail } from '../server/lib/search'
import { publishEvent, eventsSince } from '../server/lib/events'
import {
  socketIdentity,
  socketOpen,
  socketMessage,
  socketClose,
  startSocketHub,
  stopSocketHub,
} from '../server/lib/live-socket'
import { bearerIdentity } from '../server/lib/auth'
import { validateAuthorization, issueCode, exchangeTokens, resourceUrl } from '../server/lib/oauth'
import { createHash } from 'node:crypto'
const alice = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'alice@example.test',
  password: 'alice-test-password',
})
const bob = await createTestAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'bob@example.test',
  password: 'bob-test-password',
})
async function add(accountId: string, subject: string) {
  return await withAccount(accountId, async () => {
    await db().exec('DELETE FROM mailboxes;DELETE FROM live_events;')
    const mailbox = Number(
      (
        await db()
          .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','INBOX')")
          .run(await testMailAccountId())
      ).lastInsertRowid,
    )
    return Number(
      (
        await db()
          .prepare(
            'INSERT INTO messages(mailbox_id,uid,subject,date,content_hash,indexed_at) VALUES(?,?,?,?,?,?)',
          )
          .run(mailbox, 1, subject, new Date().toISOString(), hash(subject), new Date().toISOString())
      ).lastInsertRowid,
    )
  })
}
async function session(accountId: string, token: string) {
  await authDb()
    .prepare(
      'INSERT INTO sessions(token_hash,account_id,email,expires_at) VALUES(?,?,?,?) ON CONFLICT(token_hash) DO UPDATE SET account_id=excluded.account_id,email=excluded.email,expires_at=excluded.expires_at',
    )
    .run(digest(token), accountId, 'test@example.test', Date.now() + 60000)
}
function request(token?: string, origin = 'http://localhost:3010') {
  return new Request('http://localhost:3010/live', {
    headers: { Origin: origin, ...(token ? { Cookie: `imapmcp_session=${token}` } : {}) },
  })
}
beforeEach(async () => {
  await add(alice.id, 'Alice confidential')
  await add(bob.id, 'Bob confidential')
  await session(alice.id, 'alice-session')
  await session(bob.id, 'bob-session')
})
afterEach(async () => {
  setRequestAccountResolver(undefined)
  await stopSocketHub()
})
describe('Account isolation', () => {
  it('serializes concurrent account scopes inside a registry transaction without mixing RLS identities', async () => {
    await authDb()
      .transaction(async () => {
        const identities = await Promise.all(
          [alice, bob].map(account =>
            withAccount(account.id, async () => {
              const row = await db()
                .prepare("SELECT current_setting('postroom.account_id') AS account,pg_sleep(0.01)")
                .one<{ account: string }>()
              return row.account
            }),
          ),
        )
        expect(identities).toEqual([alice.id, bob.id])
        const reset = await authDb()
          .prepare("SELECT current_setting('postroom.account_id') AS account")
          .one<{ account: string }>()
        expect(reset.account).toBe('')
      })
      .immediate()
  })
  it('encrypts credentials and binds ciphertext to its account', async () => {
    // The mailbox itself now lives in a mail account; any secret in the envelope must stay sealed.
    const plain = {
      ...(await credentials(alice.id)),
      ai: { baseUrl: 'https://ai.example.test', apiKey: 'alice-secret' },
    }
    const encrypted = await encryptCredentials(alice.id, plain)
    expect(encrypted).not.toContain('alice-secret')
    expect(await decryptCredentials(alice.id, encrypted)).toEqual(plain)
    await expect(decryptCredentials(bob.id, encrypted)).rejects.toThrow()
  })
  it('keeps overlapping numeric IDs, settings and asynchronous workers in separate databases', async () => {
    const results = await Promise.all(
      [alice, bob].map(
        async account =>
          await withAccount(account.id, async () => {
            await new Promise(resolve => setTimeout(resolve, 2))
            return (await searchMail({})).messages.map(row => row.subject)
          }),
      ),
    )
    expect(results).toEqual([['Alice confidential'], ['Bob confidential']])
    await withAccount(
      alice.id,
      async () =>
        await db().prepare("UPDATE app_settings SET value='false' WHERE key='tagging.seeded'").run(),
    )
    expect(
      await withAccount(
        bob.id,
        async () => await db().prepare("SELECT value FROM app_settings WHERE key='tagging.seeded'").get(),
      ),
    ).toEqual({ value: 'true' })
  })
  it('never falls back to an owner index inside an unauthenticated request', async () => {
    setRequestAccountResolver(() => ({}))
    expect(() => db()).toThrow('authenticated account')
    setRequestAccountResolver(() => ({ accountId: bob.id }))
    expect(await db().prepare('SELECT subject FROM messages').get()).toEqual({ subject: 'Bob confidential' })
  })
  it('continues scheduled work when one account fails', async () => {
    const visited: string[] = []
    await forTaskAccounts(async () => {
      visited.push((await currentAccount())!.id)
      if ((await currentAccount())!.id === alice.id) throw new Error('Simulated account failure')
      return 'ok'
    })
    expect(visited).toContain(alice.id)
    expect(visited).toContain(bob.id)
  })
  it('binds personal MCP tokens and OAuth grants to the consenting account', async () => {
    await authDb()
      .prepare(
        'INSERT INTO api_tokens(token_hash,account_id,created_at) VALUES(?,?,?) ON CONFLICT(token_hash) DO UPDATE SET account_id=excluded.account_id,created_at=excluded.created_at',
      )
      .run(digest('bob-personal-token'), bob.id, Date.now())
    const event = requestEvent(
      new Request('http://localhost:3010/mcp', { headers: { Authorization: 'Bearer bob-personal-token' } }),
    )
    expect(await bearerIdentity(event)).toBe(true)
    expect(event.context.accountId).toBe(bob.id)
    await authDb()
      .prepare(
        'INSERT INTO oauth_clients(id,name,redirects,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,redirects=excluded.redirects,created_at=excluded.created_at',
      )
      .run('isolation-client', 'Test', JSON.stringify(['http://localhost:12345/callback']), Date.now())
    const verifier = 'v'.repeat(64)
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const p = {
      client_id: 'isolation-client',
      redirect_uri: 'http://localhost:12345/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }
    const redirect = new URL(await issueCode(await validateAuthorization(p), alice.id))
    const tokens = await exchangeTokens({
      grant_type: 'authorization_code',
      client_id: p.client_id,
      redirect_uri: p.redirect_uri,
      code: redirect.searchParams.get('code'),
      code_verifier: verifier,
      resource: resourceUrl,
    })
    expect(
      await authDb()
        .prepare('SELECT account_id FROM oauth_tokens WHERE token_hash=?')
        .get(digest(tokens.access_token)),
    ).toEqual({ account_id: alice.id })
  })
})
describe('Authenticated live updates', () => {
  it('denies missing, expired and cross-origin sessions', async () => {
    expect((await socketIdentity(request())).status).toBe(401)
    expect((await socketIdentity(request('alice-session', 'https://evil.example'))).status).toBe(403)
    await authDb().prepare('UPDATE sessions SET expires_at=0 WHERE token_hash=?').run(digest('alice-session'))
    expect((await socketIdentity(request('alice-session'))).status).toBe(401)
  })
  it('broadcasts only events from the socket account and closes a revoked session', async () => {
    const sent: unknown[] = []
    const closed: (number | undefined)[] = []
    const peer = {
      id: 'isolation-peer',
      request: request('alice-session'),
      context: {},
      send: (message: unknown) => {
        sent.push(message)
      },
      close: (code?: number) => {
        closed.push(code)
      },
    }
    await socketOpen(peer)
    await startSocketHub()
    await withAccount(bob.id, async () => await publishEvent('tags', { marker: 'bob-private' }))
    await withAccount(alice.id, async () => await publishEvent('mail', { marker: 'alice-private' }))
    await new Promise(resolve => setTimeout(resolve, 650))
    expect(JSON.stringify(sent)).toContain('alice-private')
    expect(JSON.stringify(sent)).not.toContain('bob-private')
    await authDb().prepare('DELETE FROM sessions WHERE token_hash=?').run(digest('alice-session'))
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(closed).toContain(4401)
    await socketClose(peer)
  })
  it.each([
    ['client publishing', JSON.stringify({ type: 'publish', topic: 'mail', payload: {} }), 4400],
    ['non-object messages', 'null', 4400],
    ['excessive payloads', 'x'.repeat(1025), 4408],
  ] as const)('rejects %s and retires the connection', async (_label, text, expected) => {
    const codes: number[] = []
    const peer = {
      id: 'invalid-peer',
      request: request('alice-session'),
      context: {},
      send: () => {},
      close: (code?: number) => {
        codes.push(code!)
      },
    }
    await socketOpen(peer)
    await socketMessage(peer, { text: () => text })
    expect(codes).toContain(expected)
    await socketMessage(peer, { text: () => '{"type":"ping"}' })
    expect(codes.at(-1)).toBe(4401)
    await socketClose(peer)
    expect(await withAccount(alice.id, async () => await eventsSince(0))).toEqual([])
  })
})
