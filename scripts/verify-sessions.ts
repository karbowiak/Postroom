import { authenticatedSocket, initializeScriptDatabase, closePostgres } from './lib/database-runtime'
import assert from 'node:assert/strict'
import { createECDH, randomBytes, randomUUID } from 'node:crypto'
import { H3Event } from 'h3'
import { authDb, registerAccount } from '../server/lib/accounts'
import { createSession, sessionByToken } from '../server/lib/browser-sessions'

await initializeScriptDatabase()

// Only disposable local accounts and a synthetic push subscription are used.
// This never sends mail, connects to a real mail server or sends a notification.
const base = process.env.POSTROOM_TEST_URL || 'http://localhost:3010'
const account = await registerAccount({
  host: '127.0.0.1',
  port: 1,
  user: `session-${randomUUID()}@example.test`,
  password: '',
})
let socket: WebSocket | undefined
async function issue(remember: boolean) {
  const event = new H3Event(new Request(base))
  await createSession(event, account, remember)
  const value = event.res.headers.get('set-cookie')?.match(/imapmcp_session=([^;]+)/)?.[1]
  assert.ok(value, 'session cookie was issued')
  return value
}
async function request(path: string, token?: string, method = 'GET', origin = base, body?: unknown) {
  return fetch(base + path, {
    method,
    headers: {
      Origin: origin,
      ...(token ? { Cookie: `imapmcp_session=${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  })
}
async function connect(token: string) {
  const connection = authenticatedSocket(base.replace('http:', 'ws:') + '/live', {
    headers: { Origin: base, Cookie: `imapmcp_session=${token}` },
  })
  socket = connection
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Live connection timed out')), 5000)
    connection.onmessage = event => {
      if (JSON.parse(String(event.data)).type === 'ready') {
        clearTimeout(timeout)
        resolve()
      }
    }
    connection.onerror = () => {
      clearTimeout(timeout)
      reject(new Error('Live connection failed'))
    }
  })
  return connection
}
try {
  const login = await request('/login')
  assert.equal(login.status, 200)
  assert.ok(
    (await login.text()).includes('Remember this browser for 30 days'),
    'login option is server rendered',
  )
  assert.equal((await request('/api/auth/renew', undefined, 'POST')).status, 401)
  const original = await issue(true)
  const independent = await issue(false)
  const identity = (await sessionByToken(original))!
  assert.equal((await request('/api/auth/renew', original, 'POST', 'https://evil.example')).status, 403)
  assert.equal((await request('/api/auth/logout', original, 'POST', 'https://evil.example')).status, 403)
  const curve = createECDH('prime256v1')
  curve.generateKeys()
  const subscription = await request('/api/settings/notifications', original, 'PUT', base, {
    subscription: {
      endpoint: `https://fcm.googleapis.com/fcm/send/session-${randomUUID()}`,
      keys: {
        p256dh: curve.getPublicKey().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      },
    },
  })
  assert.equal(subscription.status, 200, 'synthetic device is registered')
  const device = (await subscription.json()) as { id: string }
  assert.deepEqual(
    await authDb().prepare('SELECT session_hash FROM push_subscriptions WHERE id=?').get(device.id),
    { session_hash: identity.session_hash },
  )
  const connection = await connect(original)
  await authDb()
    .prepare('UPDATE browser_sessions SET rotated_at=? WHERE session_hash=?')
    .run(Date.now() - 25 * 3600_000, identity.session_hash)
  const renewed = await request('/api/auth/renew', original, 'POST')
  assert.equal(renewed.status, 200)
  const successor = renewed.headers.get('set-cookie')?.match(/imapmcp_session=([^;]+)/)?.[1]
  assert.ok(successor && successor !== original, 'daily renewal rotates the cookie')
  assert.equal(
    ((await renewed.json()) as { user: { expires_at: number } }).user.expires_at,
    identity.expires_at,
  )
  const concurrent = await request('/api/auth/renew', original, 'POST')
  assert.ok(
    concurrent.headers.get('set-cookie')?.includes(`imapmcp_session=${successor};`),
    'a concurrent tab receives the same successor',
  )
  await authDb()
    .prepare('UPDATE browser_sessions SET previous_expires_at=0 WHERE session_hash=?')
    .run(identity.session_hash)
  assert.equal(
    ((await request('/api/auth/session', original).then(response => response.json())) as { user: unknown })
      .user,
    null,
  )
  assert.equal((await request('/api/auth/renew', original, 'POST')).status, 401)
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Socket did not survive rotation')), 3000)
    connection.onmessage = event => {
      if (JSON.parse(String(event.data)).type === 'pong') {
        clearTimeout(timeout)
        resolve()
      }
    }
    connection.send('{"type":"ping"}')
  })
  const closed = new Promise<number>(resolve => {
    connection.onclose = event => resolve(event.code)
  })
  assert.equal((await request('/api/auth/logout', successor, 'POST')).status, 200)
  assert.equal(await Promise.race([closed, Bun.sleep(3000).then(() => 0)]), 4401)
  assert.equal((await request('/api/auth/renew', successor, 'POST')).status, 401)
  assert.equal(await authDb().prepare('SELECT 1 FROM push_subscriptions WHERE id=?').get(device.id), null)
  assert.equal((await request('/api/auth/renew', independent, 'POST')).status, 200)
  console.log(
    'Sessions verified: login option, origin checks, daily rotation, concurrent recovery, fixed expiry, live continuity, device revocation and browser isolation.',
  )
} finally {
  socket?.close()
  await authDb().prepare('DELETE FROM push_subscriptions WHERE account_id=?').run(account.id)
  await authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  await closePostgres()
}
