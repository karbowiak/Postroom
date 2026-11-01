import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { authDb, registerAccount, digest, type Account } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db } from '../server/lib/db'
import { initializeScriptDatabase, closePostgres } from './lib/database-runtime'

await initializeScriptDatabase()

// Disposable tenants, local draft writes only. Never submit email or touch real mail.
const base = process.env.POSTROOM_TEST_URL || 'http://localhost:3010'
const accounts: Account[] = []
const clients: Client[] = []
const cookies = new Map<string, string>()
async function account(label: string) {
  const row = await registerAccount({
    host: '127.0.0.1',
    port: 1,
    user: `write-${label}-${randomUUID()}@example.test`,
    password: '',
  })
  accounts.push(row)
  const session = randomUUID()
  cookies.set(row.id, `imapmcp_session=${session}`)
  await authDb()
    .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
    .run(digest(session), row.id, row.email, Date.now() + 120_000)
  return row
}
async function client(account: Account, scopes: string) {
  const token = randomUUID()
  await authDb()
    .prepare('INSERT INTO api_tokens(token_hash,account_id,created_at,scopes) VALUES(?,?,?,?)')
    .run(digest(token), account.id, Date.now(), scopes)
  const instance = new Client({ name: 'Postroom mail-write verification', version: '1' })
  clients.push(instance)
  await instance.connect(
    new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  )
  return instance
}
async function request(account: Account, path: string, method = 'GET', body?: unknown, origin = base) {
  return fetch(base + path, {
    method,
    headers: { Cookie: cookies.get(account.id)!, Origin: origin, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  })
}
try {
  const alice = await account('alice')
  const bob = await account('bob')
  const draftRequestTimes: number[] = []
  let timedId = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    const started = performance.now()
    const response = await request(alice, '/api/mail/drafts', 'POST', {
      mode: 'new',
      id: timedId || randomUUID(),
    })
    assert.equal(response.status, 200)
    const draft = await response.json()
    timedId = draft.id
    draftRequestTimes.push(Math.round(performance.now() - started))
  }
  const queue = await request(alice, '/api/mail/queue?queue=drafts')
  assert.equal(queue.status, 200)
  assert.equal((await queue.json()).total, 1, 'creation retries share one draft')
  const seeded = await request(alice, `/api/mail/drafts/${timedId}`, 'PUT', {
    id: timedId,
    revision: 1,
    to: [],
    cc: [],
    bcc: [],
    subject: 'Queue preview fixture',
    text: 'Private queue preview content',
    attachmentIds: [],
    references: [],
  })
  assert.equal(seeded.status, 200)
  await withAccount(alice.id, async () => {
    for (const [path, role] of [
      ['Sent', null],
      ['Sent Items', '\\Sent'],
    ] as const) {
      const id = Number(
        (
          await db()
            .prepare('INSERT INTO mailboxes(path,name,special_use) VALUES(?,?,?)')
            .run(path, path, role)
        ).lastInsertRowid,
      )
      await db()
        .prepare(
          "INSERT INTO messages(mailbox_id,uid,subject,date,content_hash,indexed_at) VALUES(?,1,?,'2026-10-31',?,'now')",
        )
        .run(id, path, path)
    }
  })
  const combined = await request(alice, '/api/mail?collection=sent')
  assert.equal(combined.status, 200)
  assert.equal((await combined.json()).total, 2, 'combined Sent folders')
  for (const path of ['/mail/drafts', '/mail/outbox', '/mail/sent', `/mail/drafts/${timedId}`]) {
    const response = await request(alice, path)
    assert.equal(response.status, 200, `SSR ${path}`)
    const html = await response.text()
    assert.ok(html.includes('Postroom'))
    assert.ok(!html.includes('Drafts &amp; Outbox'), 'old toolbar menu removed')
    if (path === '/mail/drafts') assert.ok(html.includes('Queue preview fixture'), 'draft list SSR')
    if (path.endsWith(timedId)) assert.ok(html.includes('Private queue preview content'), 'draft preview SSR')
  }
  const read = await client(alice, 'mail.read calendar.read contacts.read')
  const write = await client(alice, 'mail.read mail.write')
  const other = await client(bob, 'mail.read mail.write')
  const tools = (await read.listTools()).tools
  for (const tool of tools.filter(tool => tool.name.startsWith('mail_'))) {
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', tool.name)
    const schemes = (tool._meta as { securitySchemes: { scopes: string[] }[] }).securitySchemes
    const scope = schemes[0]!.scopes[0]!
    if (tool.annotations?.readOnlyHint) assert.ok(scope.endsWith('.read'), tool.name)
    else assert.ok(scope === 'mail.write' || scope === 'mail.send', tool.name)
  }
  for (const [name, args] of [
    ['mail_draft_create', { mode: 'new' }],
    ['mail_mark_read', { messageIds: [1], read: true, requestId: randomUUID() }],
    ['mail_set_flag', { messageIds: [1], flagged: true, requestId: randomUUID() }],
    ['mail_label_create', { name: 'Denied fixture', color: 'violet' }],
  ] as const) {
    const denied = await read.callTool({ name, arguments: args })
    assert.ok(denied.isError, `${name} denied for reads`)
    assert.ok(
      JSON.stringify(denied._meta?.['mcp/www_authenticate']).includes('insufficient_scope'),
      'tool-level reauthorization challenge',
    )
  }
  const created = await write.callTool({ name: 'mail_draft_create', arguments: { mode: 'new' } })
  assert.ok(!created.isError, JSON.stringify(created.content))
  const draft = created.structuredContent as { id: string; revision: number }
  const input = {
    id: draft.id,
    revision: draft.revision,
    to: ['fixture@example.test'],
    cc: [],
    bcc: [],
    subject: 'Synthetic draft only',
    text: 'No email will be submitted.',
    attachmentIds: [],
    references: [],
  }
  const saved = await request(alice, `/api/mail/drafts/${draft.id}`, 'PUT', input)
  assert.equal(saved.status, 200)
  const current = await saved.json()
  assert.equal(
    (await request(alice, `/api/mail/drafts/${draft.id}`, 'PUT', input)).status,
    409,
    'stale revision',
  )
  assert.equal((await request(bob, `/api/mail/drafts/${draft.id}`)).status, 404, 'draft ownership')
  assert.ok(
    (await other.callTool({ name: 'mail_drafts', arguments: { id: draft.id } })).isError,
    'MCP draft ownership',
  )
  assert.ok(
    (await write.callTool({ name: 'mail_send', arguments: { ...input, revision: current.revision } }))
      .isError,
    'mail.write cannot send',
  )
  const file = await request(alice, `/api/mail/drafts/${draft.id}/attachments`, 'POST', {
    filename: '../fixture.txt',
    contentType: 'text/plain',
    base64: Buffer.from('Synthetic attachment').toString('base64'),
  })
  assert.equal(file.status, 200)
  assert.equal((await file.json()).filename, 'fixture.txt')
  const prefs = await (await request(alice, '/api/settings/mail')).json()
  assert.equal(
    (await request(alice, '/api/settings/mail', 'PUT', { ...prefs, markReadDelay: 10 })).status,
    200,
  )
  assert.equal((await (await request(bob, '/api/settings/mail')).json()).markReadDelay, 3)
  assert.equal((await request(alice, '/api/mail/actions', 'POST', {}, 'https://evil.example')).status, 403)
  const large = await request(alice, `/api/mail/drafts/${draft.id}`, 'PUT', {
    ...input,
    text: 'x'.repeat(2 * 1024 * 1024),
  })
  assert.equal(large.status, 413, 'bounded draft body')
  const label = await write.callTool({
    name: 'mail_label_create',
    arguments: { name: 'Fixture label', color: 'violet' },
  })
  assert.ok(!label.isError)
  const visible = await read.callTool({ name: 'mail_drafts', arguments: { id: draft.id } })
  assert.ok(!visible.isError)
  assert.equal((visible.structuredContent as { subject: string }).subject, input.subject)
  console.log(
    JSON.stringify(
      {
        tools: tools.length,
        annotations: 'read/write scope separated',
        readTokens: 'writes denied',
        mailWrite: 'sending denied',
        drafts: 'revision checked and tenant isolated',
        attachments: 'bounded and normalized',
        settings: 'per account',
        crossOriginWrites: 'blocked',
        smtpSubmissions: 0,
        draftRequestMs: draftRequestTimes,
        draftAndOutboxPages: 'server rendered',
      },
      null,
      2,
    ),
  )
} finally {
  for (const client of clients) await client.close().catch(() => {})
  for (const account of accounts) {
    await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  }
  await closePostgres()
}
