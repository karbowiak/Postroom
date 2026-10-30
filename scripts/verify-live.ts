import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { authDb, registerAccount, digest, type Account } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { publishEvent } from '../server/lib/events'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

// Exercise the running HTTP/MCP/WebSocket stack using disposable local tenants.
// No real message data or credentials are printed, and no IMAP/DAV writes occur.
const base = 'http://localhost:3010'
const suffix = randomUUID()
const accounts: Account[] = []
const sockets: WebSocket[] = []
const tokens = new Map<string, string>()
function add(label: string) {
  const account = registerAccount({
    host: '127.0.0.1',
    port: 1,
    user: `postroom-${label}-${suffix}@example.test`,
    password: '',
  })
  accounts.push(account)
  const token = randomUUID()
  tokens.set(account.id, token)
  authDb()
    .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
    .run(digest(token), account.id, account.email, Date.now() + 60000)
  withAccount(account.id, () => {
    const mailbox = Number(
      db().prepare("INSERT INTO mailboxes(path,name) VALUES('INBOX','Inbox')").run().lastInsertRowid,
    )
    db()
      .prepare(
        'INSERT INTO messages(mailbox_id,uid,subject,date,content_hash,indexed_at) VALUES(?,?,?,?,?,?)',
      )
      .run(
        mailbox,
        1,
        `${label} private fixture`,
        new Date().toISOString(),
        hash(label),
        new Date().toISOString(),
      )
  })
  return account
}
function headers(account: Account) {
  return { Cookie: `imapmcp_session=${tokens.get(account.id)}` }
}
async function get(account: Account, path: string) {
  const response = await fetch(base + path, { headers: headers(account) })
  assert.equal(response.status, 200, path)
  return response.json()
}
async function connect(account: Account) {
  const messages: any[] = []
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/live', {
    headers: { ...headers(account), Origin: base },
  })
  sockets.push(socket)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket ready timed out')), 5000)
    socket.onmessage = event => {
      const input = JSON.parse(String(event.data))
      messages.push(input)
      if (input.type === 'ready') {
        clearTimeout(timer)
        resolve()
      }
    }
    socket.onerror = () => {
      clearTimeout(timer)
      reject(new Error('WebSocket connection failed'))
    }
  })
  return { socket, messages }
}
try {
  const alice = add('alice')
  const bob = add('bob')
  const responses = await Promise.all(
    Array.from({ length: 6 }, () => Promise.all([get(alice, '/api/mail/1'), get(bob, '/api/mail/1')])),
  )
  for (const [a, b] of responses) {
    assert.equal(a.subject, 'alice private fixture')
    assert.equal(b.subject, 'bob private fixture')
  }
  const [aStatus, bStatus] = await Promise.all([get(alice, '/api/status'), get(bob, '/api/status')])
  assert.equal(aStatus.account.id, alice.id)
  assert.equal(bStatus.account.id, bob.id)
  const settings = await get(bob, '/api/settings/connections')
  assert.equal(settings.mail.user, bob.email)
  assert.ok(!JSON.stringify(settings).includes('"password":'))
  for (const [account, own, other] of [
    [alice, 'alice', 'bob'],
    [bob, 'bob', 'alice'],
  ] as const) {
    const response = await fetch(base + '/mail/1', { headers: headers(account) })
    const body = await response.text()
    assert.equal(response.status, 200)
    assert.ok(body.includes(`${own} private fixture`))
    assert.ok(!body.includes(`${other} private fixture`))
    const token = randomUUID()
    authDb().prepare('INSERT INTO api_tokens VALUES(?,?,?)').run(digest(token), account.id, Date.now())
    const client = new Client({ name: 'Postroom tenant isolation test', version: '1' })
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      )
      const result = await client.callTool({ name: 'mail_get', arguments: { id: 1 } })
      assert.ok(!result.isError)
      assert.equal((result.structuredContent as any).subject, `${own} private fixture`)
    } finally {
      await client.close()
    }
  }
  const cross = await fetch(base + '/api/sync', {
    method: 'POST',
    headers: { ...headers(alice), Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(cross.status, 403)
  const upgrade = {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': Buffer.alloc(16, 1).toString('base64'),
  }
  for (const [extra, status] of [
    [{ Origin: base }, 401],
    [{ ...headers(alice), Origin: 'https://evil.example' }, 403],
  ] as const) {
    const response = await fetch(base + '/live', { headers: { ...upgrade, ...extra } })
    assert.equal(response.status, status)
  }
  const a = await connect(alice)
  const b = await connect(bob)
  withAccount(alice.id, () => publishEvent('mail', { marker: 'alice-only' }))
  withAccount(bob.id, () => publishEvent('tags', { marker: 'bob-only' }))
  await Bun.sleep(850)
  assert.ok(JSON.stringify(a.messages).includes('alice-only'))
  assert.ok(!JSON.stringify(a.messages).includes('bob-only'))
  assert.ok(JSON.stringify(b.messages).includes('bob-only'))
  assert.ok(!JSON.stringify(b.messages).includes('alice-only'))
  const closed = new Promise<number>(resolve => {
    a.socket.onclose = event => resolve(event.code)
  })
  authDb()
    .prepare('DELETE FROM sessions WHERE token_hash=?')
    .run(digest(tokens.get(alice.id)!))
  assert.equal(await Promise.race([closed, Bun.sleep(3000).then(() => 0)]), 4401)
  console.log(
    JSON.stringify(
      {
        concurrentAccountReads: 'isolated',
        serverRenderedMessages: 'isolated',
        mcpMailReads: 'isolated',
        connectionSettings: 'no passwords',
        crossOriginWrites: 'blocked',
        websocketHandshake: 'authenticated and origin checked',
        websocketEvents: 'isolated',
        sessionRevocation: '4401 close',
      },
      null,
      2,
    ),
  )
} finally {
  for (const socket of sockets) socket.close()
  await Bun.sleep(100)
  for (const account of accounts) {
    withAccount(account.id, () => db().close())
    authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
    for (const path of [
      account.database_path,
      account.database_path + '-wal',
      account.database_path + '-shm',
    ]) {
      rmSync(path, { force: true })
    }
  }
}
