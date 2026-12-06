import { authenticatedSocket } from './lib/database-runtime'
import assert from 'node:assert/strict'
import { authDb, digest, type Account } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { publishEvent } from '../server/lib/events'
import { recordAnnotation, listTags } from '../server/lib/tags'
import { mailIdentity } from '../server/lib/mail-identity'
import { createMailAccount } from '../server/lib/mail-accounts'
import type { LiveMessage } from '../shared/live'
import {
  verificationBaseUrl,
  withVerificationContext,
  type VerificationContext,
} from './lib/verification-context'

// Exercise the running HTTP/MCP/WebSocket stack using disposable local tenants.
// No real message data or credentials are printed, and no IMAP/DAV writes occur.
const base = verificationBaseUrl()
const tokens = new Map<string, string>()
const messageIds = new Map<string, number>()
async function add(context: VerificationContext, label: string) {
  const account = await context.createAccount(`postroom-${label}`)
  tokens.set(account.id, (await context.issueSession(account, 60000)).token)
  await withAccount(account.id, async () => {
    const mailbox = Number(
      (await db().prepare("INSERT INTO mailboxes(path,name) VALUES('INBOX','Inbox')").run()).lastInsertRowid,
    )
    const message = await db()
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
    messageIds.set(account.id, message.lastInsertRowid)
  })
  return account
}
function headers(account: Account) {
  return { Cookie: `imapmcp_session=${tokens.get(account.id)}` }
}
async function get(account: Account, path: string) {
  const response = await fetch(
    base + path.replace(/\/mail\/1(?=\/|$)/, '/mail/' + messageIds.get(account.id)),
    { headers: headers(account) },
  )
  assert.equal(response.status, 200, path)
  return response.json()
}
async function connect(context: VerificationContext, account: Account) {
  const messages: LiveMessage[] = []
  const socket = authenticatedSocket(base.replace('http:', 'ws:') + '/live', {
    headers: { ...headers(account), Origin: base },
  })
  context.defer(() => socket.close())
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
await withVerificationContext(base, async context => {
  const alice = await add(context, 'alice')
  const bob = await add(context, 'bob')
  const responses = await Promise.all(
    Array.from({ length: 6 }, async () => Promise.all([get(alice, '/api/mail/1'), get(bob, '/api/mail/1')])),
  )
  for (const [a, b] of responses) {
    assert.equal(a.subject, 'alice private fixture')
    assert.equal(b.subject, 'bob private fixture')
  }
  const [aStatus, bStatus] = await Promise.all([get(alice, '/api/status'), get(bob, '/api/status')])
  assert.equal(aStatus.account.id, alice.id)
  assert.equal(bStatus.account.id, bob.id)
  await withAccount(bob.id, async () =>
    createMailAccount({
      label: '',
      email: bob.email,
      host: '127.0.0.1',
      port: 1,
      security: 'tls',
      user: bob.email,
      password: 'fixture-mail-password',
    }),
  )
  const settings = await get(bob, '/api/settings/mail/accounts')
  assert.deepEqual(
    settings.accounts.map((item: { user: string }) => item.user),
    [bob.email],
  )
  assert.ok(!JSON.stringify(settings).includes('fixture-mail-password'))
  const bundleId = await withAccount(alice.id, async () => {
    const [tag, review] = await listTags()
    for (const [path, role] of [
      ['Deleted Items', '\\Trash'],
      ['Unwanted', '\\Junk'],
    ]) {
      const box = Number(
        (
          await db()
            .prepare('INSERT INTO mailboxes(path,name,special_use) VALUES(?,?,?)')
            .run(path!, path!, role!)
        ).lastInsertRowid,
      )
      const mail = Number(
        (
          await db()
            .prepare(
              "INSERT INTO messages(mailbox_id,uid,subject,date,content_hash,indexed_at) VALUES(?,1,?,'2026-10-31',?,'now')",
            )
            .run(box, path!, hash(path!))
        ).lastInsertRowid,
      )
      await recordAnnotation(
        await mailIdentity(mail),
        role === '\\Trash' ? tag! : review!,
        'ai',
        role === '\\Trash' ? 'accepted' : 'suggested',
        null,
        null,
        null,
        false,
      )
    }
    await recordAnnotation(
      await mailIdentity(messageIds.get(alice.id)!),
      tag!,
      'manual',
      'accepted',
      null,
      null,
      null,
      false,
    )
    await recordAnnotation(
      await mailIdentity(messageIds.get(alice.id)!),
      review!,
      'ai',
      'suggested',
      null,
      null,
      null,
      false,
    )
    return tag!.id
  })
  const tagCount = (response: { counts: { id: number; count: number }[] }) =>
    response.counts.find(row => row.id === bundleId)?.count || 0
  assert.equal(tagCount(await get(alice, '/api/mail/bundles?folder=INBOX')), 1)
  assert.equal(tagCount(await get(alice, '/api/mail/bundles?collection=trash')), 1)
  assert.equal(tagCount(await get(alice, '/api/mail/bundles')), 2)
  assert.equal(
    tagCount(await get(bob, '/api/mail/bundles?folder=INBOX')),
    0,
    'bundle counts are tenant isolated',
  )
  assert.equal(
    (await get(alice, `/api/mail?folder=INBOX&tagId=${bundleId}`)).messages[0].subject,
    'alice private fixture',
  )
  assert.equal(
    (await get(alice, `/api/mail?collection=trash&tagId=${bundleId}`)).messages[0].subject,
    'Deleted Items',
  )
  assert.equal((await get(alice, '/api/mail?review=true')).total, 1, 'Needs Review excludes Junk')
  assert.equal((await get(alice, '/api/tags')).classification.review, 1, 'review counter excludes Junk')
  const filtered = await fetch(base + `/mail/bundle/${bundleId}/deleted`, { headers: headers(alice) })
  assert.equal(filtered.status, 200)
  const filteredHtml = await filtered.text()
  assert.ok(filteredHtml.includes('Deleted · '), 'filtered mailbox title is server rendered')
  assert.ok(filteredHtml.includes('Deleted Items'), 'filtered mailbox contains only scoped mail')
  for (const [account, own, other] of [
    [alice, 'alice', 'bob'],
    [bob, 'bob', 'alice'],
  ] as const) {
    const response = await fetch(base + '/mail/' + messageIds.get(account.id), { headers: headers(account) })
    const body = await response.text()
    assert.equal(response.status, 200)
    assert.ok(body.includes(`${own} private fixture`))
    assert.ok(!body.includes(`${other} private fixture`))
    const client = await context.connectMcp(account)
    const result = await client.callTool({
      name: 'mail_get',
      arguments: { id: messageIds.get(account.id) },
    })
    assert.ok(!result.isError)
    const content = result.structuredContent
    assert.ok(content && typeof content === 'object' && 'subject' in content)
    assert.equal(content.subject, `${own} private fixture`)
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
  const a = await connect(context, alice)
  const b = await connect(context, bob)
  await withAccount(alice.id, async () => await publishEvent('mail', { marker: 'alice-only' }))
  await withAccount(bob.id, async () => await publishEvent('tags', { marker: 'bob-only' }))
  await Bun.sleep(850)
  assert.ok(JSON.stringify(a.messages).includes('alice-only'))
  assert.ok(!JSON.stringify(a.messages).includes('bob-only'))
  assert.ok(JSON.stringify(b.messages).includes('bob-only'))
  assert.ok(!JSON.stringify(b.messages).includes('alice-only'))
  const closed = new Promise<number>(resolve => {
    a.socket.onclose = event => resolve(event.code)
  })
  await authDb()
    .prepare('DELETE FROM sessions WHERE token_hash=?')
    .run(digest(tokens.get(alice.id)!))
  assert.equal(await Promise.race([closed, Bun.sleep(3000).then(() => 0)]), 4401)
  console.log(
    JSON.stringify(
      {
        concurrentAccountReads: 'isolated',
        serverRenderedMessages: 'isolated',
        mcpMailReads: 'isolated',
        mailSettings: 'no passwords',
        crossOriginWrites: 'blocked',
        websocketHandshake: 'authenticated and origin checked',
        websocketEvents: 'isolated',
        sessionRevocation: '4401 close',
        bundles: 'folder scoped, counts isolated, filtered URLs server rendered',
        review: 'junk excluded',
      },
      null,
      2,
    ),
  )
})
