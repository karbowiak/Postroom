// The native app keeps its session between launches in the platform's secure store
// (platform/savedSession.ts), here a stand-in for postroom-native's SecureStore. The server is a
// stub of the network: it hands out a session cookie at sign-in and knows the sessions it gave.
// All accounts and values are synthetic.
import { expect, open, test } from 'nsh/test'
import type { StubRequest } from 'nsh/test'
import { fromAccountMenu } from './helpers'
import type { App } from './helpers'

const base = 'http://127.0.0.1:3210'
const email = 'alex@postroom.example'
const password = 'synthetic-password-for-tests'
const user = { accountId: '1', email, name: 'Alex Morgan', role: 'admin', mailConnected: false, expires_at: Date.parse('2027-01-01T00:00:00Z') }

/** The Cookie header of a request. */
const cookieOf = (request: StubRequest) => Object.entries(request.headers).find(([name]) => name.toLowerCase() === 'cookie')?.[1] ?? ''

/** The server's side: the sessions it handed out, and its answers. */
function stubServer() {
  const sessions = new Set<string>()
  let next = 0
  const token = (request: StubRequest) => /(?:^|;\s*)imapmcp_session=([^;]+)/.exec(cookieOf(request))?.[1] ?? ''
  const signedIn = (request: StubRequest) => sessions.has(token(request))
  // Every other route: 401 without a session, as the backend's middleware answers; this test needs no data.
  const elsewhere = (request: StubRequest) => signedIn(request)
    ? { status: 404, body: { message: 'Not part of this test.' } }
    : { status: 401, body: { message: 'Sign in to continue.' } }
  const network = {
    [`GET ${base}/api/auth/session`]: (request: StubRequest) => ({ body: { user: signedIn(request) ? user : null } }),
    [`GET ${base}/api/auth/options`]: { body: { setup: false, signup: false } },
    [`POST ${base}/api/auth/login`]: (request: StubRequest) => {
      const body = JSON.parse(request.body ?? '{}') as { email?: string; password?: string }
      if (body.email !== email || body.password !== password) return { status: 401, body: { message: 'Email or password is not correct.' } }
      const issued = `issued-${++next}`
      sessions.add(issued)
      return { body: { email }, headers: { 'set-cookie': `imapmcp_session=${issued}; Path=/; HttpOnly; SameSite=Lax` } }
    },
    [`POST ${base}/api/auth/logout`]: (request: StubRequest) => {
      sessions.delete(token(request))
      return { body: { ok: true }, headers: { 'set-cookie': 'imapmcp_session=; Path=/; Max-Age=0; HttpOnly' } }
    },
    [`GET ${base}/*`]: elsewhere,
    [`POST ${base}/*`]: elsewhere,
    [`PUT ${base}/*`]: elsewhere,
    [`PATCH ${base}/*`]: elsewhere,
    [`DELETE ${base}/*`]: elsewhere,
  }
  return { sessions, network }
}

/** A stand-in for the platform's secure store that lists what the app asked of it. */
function fakeSecureStore(options: { available?: boolean } = {}) {
  const saved = new Map<string, string>()
  const calls: string[] = []
  const modules = {
    'postroom-native': {
      'SecureStore.available': () => options.available ?? true,
      'SecureStore.get': (key: unknown) => { calls.push(`get ${key}`); return saved.get(String(key)) ?? null },
      'SecureStore.set': (key: unknown, value: unknown) => { calls.push(`set ${key}`); saved.set(String(key), String(value)); return null },
      'SecureStore.delete': (key: unknown) => { calls.push(`delete ${key}`); saved.delete(String(key)); return null },
    },
  }
  return { saved, calls, modules }
}

/** A plain-text session an earlier development build left in nsh Storage. */
const leftover = { 'postroom.server': base, 'postroom.dev-session': JSON.stringify({ base, header: 'imapmcp_session=leftover' }) }

/** One launch of the app on macOS, signed in or at Sign in. */
async function launch(server: ReturnType<typeof stubServer>, store: ReturnType<typeof fakeSecureStore>, storage: Record<string, string> = { 'postroom.server': base }) {
  const app = await open('../ApiApp.tsx', { platform: 'macos', width: 1440, height: 900, storage, network: server.network, modules: store.modules })
  await app.setViewport(1440, 900)
  await app.waitUntil(() => app.shows('id:signin-email') || app.shows('id:nav-mail'), { timeout: 10_000 })
  return app
}

async function signIn(app: App) {
  await app.type('id:signin-email', email)
  await app.type('id:signin-password', password)
  await app.press('id:signin-submit')
  await app.waitFor('id:nav-mail')
}

/** No session goes to nsh Storage, the app's plain file. */
function plainStorageHoldsNoSession(app: App) {
  const storage = app.storage()
  return !('postroom.dev-session' in storage) && !Object.values(storage).some(value => value.includes('imapmcp_session'))
}

/** The Cookie header of the app's requests to `path`. */
const cookiesSentTo = (app: App, path: string) => app.requests().filter(request => request.url === base + path).map(cookieOf)

test('a signed-in session survives a restart, and Sign out deletes it', async () => {
  const server = stubServer()
  const store = fakeSecureStore()
  const first = await launch(server, store, leftover)
  expect(first.shows('id:signin-email')).toBe(true)
  await signIn(first)
  await first.waitUntil(() => store.saved.size === 1)
  const [key, header] = [...store.saved][0]!
  expect(key.startsWith(base)).toBe(true)
  expect(header).toBe('imapmcp_session=issued-1')
  // The plain-text copy an earlier development build kept is gone.
  expect(plainStorageHoldsNoSession(first)).toBe(true)

  // The next launch restores it before its first request: no Sign in.
  const second = await launch(server, store)
  expect(second.shows('id:nav-mail')).toBe(true)
  expect(cookiesSentTo(second, '/api/auth/session')[0]).toBe('imapmcp_session=issued-1')
  expect(store.calls.slice(0, 3)).toEqual([`get ${key}`, `set ${key}`, `get ${key}`])

  await second.waitFor('id:account-menu')
  await fromAccountMenu(second, 'sign-out')
  await second.waitFor('id:signin')
  expect(second.texts()).toContain('You signed out.')
  await second.waitUntil(() => store.saved.size === 0)
  expect(store.calls.at(-1)).toBe(`delete ${key}`)
  expect(plainStorageHoldsNoSession(second)).toBe(true)

  const third = await launch(server, store)
  expect(third.shows('id:signin-email')).toBe(true)
})

test('a session the server ends with a 401 is deleted, and so is one it forgot while the app was closed', async () => {
  const server = stubServer()
  const store = fakeSecureStore()
  const app = await launch(server, store)
  await signIn(app)
  await app.waitUntil(() => store.saved.size === 1)
  const [key] = [...store.saved.keys()]

  server.sessions.clear()
  await app.press('id:nav-contacts')
  await app.waitFor('id:signin')
  expect(app.texts()).toContain('Your session ended. Sign in again to keep working.')
  await app.waitUntil(() => store.saved.size === 0)
  expect(store.calls.at(-1)).toBe(`delete ${key}`)

  // A saved session the server no longer knows: Sign in, and the dead one is deleted.
  store.saved.set(key!, 'imapmcp_session=expired-while-closed')
  const later = await launch(server, store)
  expect(later.shows('id:signin-email')).toBe(true)
  await later.waitUntil(() => store.saved.size === 0)
})

test('a session the store cannot read means signing in again, and the sign-in replaces it', async () => {
  const server = stubServer()
  const store = fakeSecureStore()
  const reading = store.modules['postroom-native']
  // macOS refuses an item an earlier build saved: the update changed the app's signature.
  const refused = {
    ...store.modules,
    'postroom-native': { ...reading, 'SecureStore.get': () => { throw new Error('This build of Postroom may not read what an earlier build saved.') } },
  }
  server.sessions.add('from-the-old-build')
  const app = await open('../ApiApp.tsx', { platform: 'macos', width: 1440, height: 900, storage: { 'postroom.server': base }, network: server.network, modules: refused })
  await app.setViewport(1440, 900)
  await app.waitFor('id:signin-email', { timeout: 10_000 })
  expect(cookiesSentTo(app, '/api/auth/session')[0]).not.toBe('imapmcp_session=from-the-old-build')
  await signIn(app)
  await app.waitUntil(() => store.saved.size === 1)
  expect([...store.saved.values()]).toEqual(['imapmcp_session=issued-1'])
})

test('without a secure store the app signs in again at each start and keeps nothing', async () => {
  const server = stubServer()
  const store = fakeSecureStore({ available: false })
  const first = await launch(server, store, leftover)
  await signIn(first)
  await first.wait(100)
  expect(store.calls).toEqual([])
  expect(plainStorageHoldsNoSession(first)).toBe(true)

  const second = await launch(server, store)
  expect(second.shows('id:signin-email')).toBe(true)
  expect(store.calls).toEqual([])
})
