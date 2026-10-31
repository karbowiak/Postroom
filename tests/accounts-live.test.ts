import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { H3Event } from 'h3'
import {
  authDb,
  registerAccount,
  credentials,
  encryptCredentials,
  decryptCredentials,
  digest,
  forTaskAccounts,
  currentAccount,
} from '../server/lib/accounts'
import { withAccount, setRequestAccountResolver } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { databasePath } from '../server/lib/config'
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

const alice = registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'alice@example.test',
  password: 'alice-test-password',
})
const bob = registerAccount({
  host: 'mail.example.test',
  port: 993,
  user: 'bob@example.test',
  password: 'bob-test-password',
})
function add(accountId: string, subject: string) {
  return withAccount(accountId, () => {
    db().exec('DELETE FROM mailboxes;DELETE FROM live_events;')
    const mailbox = Number(
      db().prepare("INSERT INTO mailboxes(path,name) VALUES('INBOX','INBOX')").run().lastInsertRowid,
    )
    return Number(
      db()
        .prepare(
          'INSERT INTO messages(mailbox_id,uid,subject,date,content_hash,indexed_at) VALUES(?,?,?,?,?,?)',
        )
        .run(mailbox, 1, subject, new Date().toISOString(), hash(subject), new Date().toISOString())
        .lastInsertRowid,
    )
  })
}
function session(accountId: string, token: string) {
  authDb()
    .prepare('INSERT OR REPLACE INTO sessions VALUES(?,?,?,?)')
    .run(digest(token), accountId, 'test@example.test', Date.now() + 60000)
}
function request(token?: string, origin = 'http://localhost:3010') {
  return new Request('http://localhost:3010/live', {
    headers: { Origin: origin, ...(token ? { Cookie: `imapmcp_session=${token}` } : {}) },
  })
}
beforeEach(() => {
  add(alice.id, 'Alice confidential')
  add(bob.id, 'Bob confidential')
  session(alice.id, 'alice-session')
  session(bob.id, 'bob-session')
})
afterEach(() => {
  setRequestAccountResolver(undefined)
  stopSocketHub()
})
afterAll(() => {
  for (const account of [alice, bob]) withAccount(account.id, () => db().close())
  rmSync(dirname(databasePath), { recursive: true, force: true })
})

describe('Account isolation', () => {
  it('encrypts credentials and binds ciphertext to its account', () => {
    const plain = credentials(alice.id)
    const encrypted = encryptCredentials(alice.id, plain)
    expect(encrypted).not.toContain(plain.mail.password)
    expect(decryptCredentials(alice.id, encrypted)).toEqual(plain)
    expect(() => decryptCredentials(bob.id, encrypted)).toThrow()
  })
  it('keeps overlapping numeric IDs, settings and asynchronous workers in separate databases', async () => {
    const results = await Promise.all(
      [alice, bob].map(account =>
        withAccount(account.id, async () => {
          await new Promise(resolve => setTimeout(resolve, 2))
          return (await searchMail({})).messages.map(row => row.subject)
        }),
      ),
    )
    expect(results).toEqual([['Alice confidential'], ['Bob confidential']])
    withAccount(alice.id, () =>
      db().prepare("UPDATE app_settings SET value='false' WHERE key='tagging.seeded'").run(),
    )
    expect(
      withAccount(bob.id, () =>
        db().prepare("SELECT value FROM app_settings WHERE key='tagging.seeded'").get(),
      ),
    ).toEqual({ value: 'true' })
  })
  it('never falls back to an owner index inside an unauthenticated request', () => {
    setRequestAccountResolver(() => ({}))
    expect(() => db()).toThrow('authenticated account')
    setRequestAccountResolver(() => ({ accountId: bob.id }))
    expect(db().prepare('SELECT subject FROM messages').get()).toEqual({ subject: 'Bob confidential' })
  })
  it('continues scheduled work when one account fails', async () => {
    const visited: string[] = []
    await forTaskAccounts(async () => {
      visited.push(currentAccount()!.id)
      if (currentAccount()!.id === alice.id) throw new Error('Simulated account failure')
      return 'ok'
    })
    expect(visited).toContain(alice.id)
    expect(visited).toContain(bob.id)
  })
  it('binds personal MCP tokens and OAuth grants to the consenting account', () => {
    authDb()
      .prepare('INSERT OR REPLACE INTO api_tokens(token_hash,account_id,created_at) VALUES(?,?,?)')
      .run(digest('bob-personal-token'), bob.id, Date.now())
    const event = new H3Event(
      new Request('http://localhost:3010/mcp', { headers: { Authorization: 'Bearer bob-personal-token' } }),
    )
    expect(bearerIdentity(event)).toBe(true)
    expect(event.context.accountId).toBe(bob.id)
    authDb()
      .prepare('INSERT OR REPLACE INTO oauth_clients VALUES(?,?,?,?)')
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
    const redirect = new URL(issueCode(validateAuthorization(p), alice.id))
    const tokens = exchangeTokens({
      grant_type: 'authorization_code',
      client_id: p.client_id,
      redirect_uri: p.redirect_uri,
      code: redirect.searchParams.get('code'),
      code_verifier: verifier,
      resource: resourceUrl,
    })
    expect(
      authDb()
        .prepare('SELECT account_id FROM oauth_tokens WHERE token_hash=?')
        .get(digest(tokens.access_token)),
    ).toEqual({ account_id: alice.id })
  })
})

describe('Authenticated live updates', () => {
  it('denies missing, expired and cross-origin sessions', () => {
    expect(socketIdentity(request()).status).toBe(401)
    expect(socketIdentity(request('alice-session', 'https://evil.example')).status).toBe(403)
    authDb().prepare('UPDATE sessions SET expires_at=0 WHERE token_hash=?').run(digest('alice-session'))
    expect(socketIdentity(request('alice-session')).status).toBe(401)
  })
  it('broadcasts only events from the socket account and closes a revoked session', async () => {
    const sent: any[] = []
    const closed: any[] = []
    const peer = {
      id: 'isolation-peer',
      request: request('alice-session'),
      context: {},
      send: (message: any) => {
        sent.push(message)
      },
      close: (code?: number) => {
        closed.push(code)
      },
    }
    socketOpen(peer)
    startSocketHub()
    withAccount(bob.id, () => publishEvent('tags', { marker: 'bob-private' }))
    withAccount(alice.id, () => publishEvent('mail', { marker: 'alice-private' }))
    await new Promise(resolve => setTimeout(resolve, 650))
    expect(JSON.stringify(sent)).toContain('alice-private')
    expect(JSON.stringify(sent)).not.toContain('bob-private')
    authDb().prepare('DELETE FROM sessions WHERE token_hash=?').run(digest('alice-session'))
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(closed).toContain(4401)
    socketClose(peer)
  })
  it('rejects client publishing and excessive payloads', () => {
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
    socketOpen(peer)
    socketMessage(peer, { text: () => JSON.stringify({ type: 'publish', topic: 'mail', payload: {} }) })
    expect(codes).toContain(4400)
    socketMessage(peer, { text: () => 'null' })
    expect(codes.filter(code => code === 4400)).toHaveLength(2)
    socketMessage(peer, { text: () => 'x'.repeat(1025) })
    expect(codes).toContain(4408)
    socketClose(peer)
    expect(withAccount(alice.id, () => eventsSince(0))).toEqual([])
  })
})
