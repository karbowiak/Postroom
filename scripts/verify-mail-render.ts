import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { authDb, registerAccount, digest, type Account } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { simpleParser } from 'mailparser'
import { cacheParsedMail } from '../server/lib/mail-render/cache'

// Synthetic tenants only: no real sender grants, IMAP writes or external assets.
const base = 'http://localhost:3010'
const suffix = randomUUID()
const accounts: Account[] = []
const tokens = new Map<string, string>()
async function add(label: string) {
  const account = registerAccount({
    host: '127.0.0.1',
    port: 1,
    user: `render-${label}-${suffix}@example.test`,
    password: '',
  })
  accounts.push(account)
  const token = randomUUID()
  tokens.set(account.id, token)
  authDb()
    .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
    .run(digest(token), account.id, account.email, Date.now() + 60_000)
  await withAccount(account.id, async () => {
    const mailbox = Number(
      db().prepare("INSERT INTO mailboxes(path,name) VALUES('INBOX','Inbox')").run().lastInsertRowid,
    )
    db()
      .prepare(
        "INSERT INTO messages(mailbox_id,uid,subject,date,text,content_hash,indexed_at) VALUES(?,1,?,'now','Plain original',?,'now')",
      )
      .run(mailbox, label, hash(label))
    const parsed = await simpleParser(
      `From: "Trusted looking name" <news@example.test>\r\nMIME-Version: 1.0\r\nContent-Type: text/html\r\n\r\n<table><tr><td>${label} private content<img src="https://assets.example.test/image.png"></td></tr></table><script>parent.document.cookie</script>`,
      { skipImageLinks: true, skipTextToHtml: true },
    )
    await cacheParsedMail(1, parsed)
  })
  return account
}
async function request(
  account: Account | undefined,
  path: string,
  method = 'POST',
  body: unknown = {},
  origin = base,
) {
  return fetch(base + path, {
    method,
    headers: {
      ...(account ? { Cookie: `imapmcp_session=${tokens.get(account.id)}` } : {}),
      Origin: origin,
      'Content-Type': 'application/json',
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  })
}
async function ok(account: Account, path: string, method = 'POST', body: unknown = {}) {
  const response = await request(account, path, method, body)
  assert.equal(response.status, 200, path)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  return response.json() as Promise<any>
}
try {
  const alice = await add('alice')
  const bob = await add('bob')
  const route = '/api/mail/1/render'
  const policy = '/api/mail/1/sender-policy'
  const start = performance.now()
  const [a, b] = await Promise.all([ok(alice, route), ok(bob, route)])
  assert.ok(a.document.includes('alice private content'))
  assert.ok(!a.document.includes('bob private content'))
  assert.ok(b.document.includes('bob private content'))
  assert.equal(a.externalAllowed, false)
  assert.ok(!a.document.includes('https://assets.example.test'))
  assert.ok(!a.document.includes('<script>'))
  const once = await ok(alice, route, 'POST', { external: 'once' })
  assert.equal(once.externalAllowed, true)
  assert.equal(once.alwaysAllowed, false)
  assert.ok(once.document.includes('src="https://assets.example.test/image.png"'))
  assert.ok(once.document.includes('script-src &#39;none&#39;'))
  assert.equal((await ok(alice, route)).externalAllowed, false)
  assert.deepEqual(await ok(alice, policy, 'PUT', { allow: true }), {
    senderAddress: 'news@example.test',
    alwaysAllowed: true,
  })
  assert.equal((await ok(alice, route)).externalAllowed, true)
  assert.equal((await ok(bob, route)).externalAllowed, false)
  assert.equal(
    (await ok(alice, '/api/settings/mail-rendering', 'GET')).senders[0].address,
    'news@example.test',
  )
  assert.deepEqual((await ok(bob, '/api/settings/mail-rendering', 'GET')).senders, [])
  await ok(alice, policy, 'PUT', { allow: false })
  assert.equal((await ok(alice, route)).externalAllowed, false)
  assert.equal((await request(undefined, route)).status, 401)
  assert.equal((await request(alice, policy, 'PUT', { allow: true }, 'https://evil.example')).status, 403)
  assert.equal((await request(alice, route, 'POST', { external: 'unknown' })).status, 400)
  console.log(
    JSON.stringify(
      {
        tenantDocuments: 'isolated',
        default: 'external assets blocked',
        once: 'browser URLs enabled without saved permission',
        always: 'exact sender persisted for one account',
        revocation: 'blocked on next render',
        authentication: 'required',
        crossOriginWrites: 'blocked',
        elapsedMs: Math.round(performance.now() - start),
      },
      null,
      2,
    ),
  )
} finally {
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
