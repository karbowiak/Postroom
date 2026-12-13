// The native transport's session (api/http.ts `cookies`): the cookie goes out as a Cookie header,
// writes carry the server's Origin, the platform's cookie jar is left out, and the platform's secure
// store keeps the session between launches (platform/savedSession.ts).
import { expect, test } from 'nsh/test'
import { createApi } from '../api/client'
import { httpTransport, memoryCookies, noSessionCookie } from '../api/http'
import { persistedCookies, secureStore, sessionKey } from '../platform/savedSession'
import type { KeyValueStore } from '../platform/savedSession'

type Sent = { url: string; method: string; headers: Record<string, string>; credentials?: string }

function recordingFetch(replies: Response[]) {
  const sent: Sent[] = []
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) }, credentials: init?.credentials })
    return replies.shift()!
  }) as typeof fetch
  return { fetcher, sent }
}

const json = (body: unknown, headers: [string, string][] = []) => {
  const all = new Headers({ 'content-type': 'application/json' })
  for (const [name, value] of headers) all.append(name, value)
  return new Response(JSON.stringify(body), { status: 200, headers: all })
}

const token = 'a'.repeat(43)

test('memoryCookies keeps what Set-Cookie sets and drops an expired cookie', () => {
  const cookies = memoryCookies(() => Date.parse('2026-12-08T12:00:00Z'))
  cookies.capture([`imapmcp_session=${token}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`])
  expect(cookies.header()).toBe(`imapmcp_session=${token}`)
  cookies.capture(['other=1; Path=/'])
  expect(cookies.header()).toBe(`imapmcp_session=${token}; other=1`)
  cookies.capture(['imapmcp_session=; Path=/; Max-Age=0; HttpOnly'])
  cookies.capture(['other=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT'])
  expect(cookies.header()).toBe('')
})

test('a native session sends the cookie by hand, Origin on writes, and omits the platform jar', async () => {
  const cookies = memoryCookies()
  const { fetcher, sent } = recordingFetch([
    json({ user: null }),
    json({ ok: true }, [['set-cookie', `imapmcp_session=${token}; Path=/; Max-Age=60; HttpOnly; SameSite=Lax`]]),
    json({ user: { id: '1' } }),
    json({ ok: true }, [['set-cookie', 'imapmcp_session=; Path=/; Max-Age=0']]),
    json({ user: null }),
  ])
  const transport = httpTransport({ baseUrl: 'http://127.0.0.1:4173', fetch: fetcher, cookies })
  const api = createApi(transport)
  await api.get('/api/auth/session')
  const login = await transport({ method: 'post', path: '/api/auth/login', params: {}, query: {}, body: { email: 'a@example.test', password: 'synthetic' } })
  expect(login.headers?.['set-cookie']).toBeUndefined()
  await api.get('/api/auth/session')
  await api.post('/api/auth/logout')
  await api.get('/api/auth/session')

  expect(sent.every(request => request.credentials === 'omit')).toBe(true)
  // Without a session it still names a cookie, so the platform's jar cannot add its own.
  expect(sent[0]!.headers.cookie).toBe(noSessionCookie)
  expect(sent[0]!.headers.origin).toBeUndefined()
  expect(sent[1]!.headers.origin).toBe('http://127.0.0.1:4173')
  expect(sent[2]!.headers.cookie).toBe(`imapmcp_session=${token}`)
  expect(sent[2]!.headers.origin).toBeUndefined()
  expect(sent[3]!.headers.cookie).toBe(`imapmcp_session=${token}`)
  expect(sent[3]!.headers.origin).toBe('http://127.0.0.1:4173')
  expect(sent[4]!.headers.cookie).toBe(noSessionCookie)
})

test('a session from one server is not sent to another', async () => {
  const cookies = memoryCookies()
  let base = 'http://127.0.0.1:4173'
  const { fetcher, sent } = recordingFetch([
    json({ ok: true }, [['set-cookie', `imapmcp_session=${token}; Path=/`]]),
    json({ user: null }),
  ])
  const api = createApi(httpTransport({ get baseUrl() { return base }, fetch: fetcher, cookies }))
  await api.post('/api/auth/login', { body: { email: 'a@example.test', password: 'synthetic' } })
  base = 'https://mail.example.test'
  await api.get('/api/auth/session')
  expect(sent[1]!.url).toBe('https://mail.example.test/api/auth/session')
  expect(sent[1]!.headers.cookie).toBe(noSessionCookie)
})

test('the web transport leaves cookies to the browser', async () => {
  const { fetcher, sent } = recordingFetch([json({ ok: true })])
  await createApi(httpTransport({ baseUrl: '', fetch: fetcher })).post('/api/auth/logout')
  expect(sent[0]!.credentials).toBe('include')
  expect(sent[0]!.headers.origin).toBeUndefined()
  expect(sent[0]!.headers.cookie).toBeUndefined()
})

test('write request IDs are UUIDs, as the contract says', async () => {
  const { requestId } = await import('../state/core')
  expect(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId())).toBe(true)
})

/** A secure store in memory that lists what the app asked of it. `readable: false` refuses reads, as macOS does after an update. */
function memoryStore(initial: Record<string, string> = {}, options: { readable?: boolean } = {}) {
  const saved = new Map(Object.entries(initial))
  const calls: string[] = []
  const store: KeyValueStore = {
    async getItem(key) {
      calls.push(`get ${key}`)
      if (options.readable === false) throw new Error('This build of Postroom may not read what an earlier build saved.')
      return saved.get(key) ?? null
    },
    async setItem(key, value) { calls.push(`set ${key}`); saved.set(key, value) },
    async removeItem(key) { calls.push(`delete ${key}`); saved.delete(key) },
  }
  return { saved, calls, store }
}

/** Lets the store's queued writes finish. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

const server = 'http://127.0.0.1:3210'
const rotated = 'b'.repeat(43)

test('a saved session is restored before the first request and saved again only when it changes', async () => {
  const { saved, calls, store } = memoryStore({ [server]: `imapmcp_session=${token}` })
  const { fetcher, sent } = recordingFetch([
    json({ user: { id: '1' } }),
    json({ ok: true }),
    json({ user: { id: '1' } }, [['set-cookie', `imapmcp_session=${rotated}; Path=/; HttpOnly; SameSite=Lax`]]),
    json({ ok: true }, [['set-cookie', 'imapmcp_session=; Path=/; Max-Age=0']]),
  ])
  const api = createApi(httpTransport({ baseUrl: server, fetch: fetcher, cookies: persistedCookies(memoryCookies(), store) }))
  await api.get('/api/auth/session')
  expect(sent[0]!.headers.cookie).toBe(`imapmcp_session=${token}`)
  // A response without Set-Cookie writes nothing; a rotated session is saved.
  await api.get('/api/status')
  await api.post('/api/auth/renew')
  await settle()
  expect(saved.get(server)).toBe(`imapmcp_session=${rotated}`)
  // Signing out deletes it.
  await api.post('/api/auth/logout')
  await settle()
  expect(saved.size).toBe(0)
  expect(calls).toEqual([`get ${server}`, `set ${server}`, `delete ${server}`])
})

test('each server keeps its own session, and a development build its own key', async () => {
  const other = 'https://mail.example.test'
  const { saved, store } = memoryStore({ [server]: 'imapmcp_session=one', [other]: 'imapmcp_session=two' })
  let base = server
  const { fetcher, sent } = recordingFetch([json({}), json({}), json({}), json({ ok: true })])
  const cookies = persistedCookies(memoryCookies(), store)
  const api = createApi(httpTransport({ get baseUrl() { return base }, fetch: fetcher, cookies }))
  await api.get('/api/auth/session')
  base = other
  await api.get('/api/auth/session')
  base = server
  await api.get('/api/auth/session')
  expect(sent.map(request => request.headers.cookie)).toEqual(['imapmcp_session=one', 'imapmcp_session=two', 'imapmcp_session=one'])
  // Forgetting this server's session leaves the other's.
  cookies.clear()
  await settle()
  expect([...saved.keys()]).toEqual([other])

  expect(sessionKey('https://mail.example.test/')).toBe('https://mail.example.test')
  expect(sessionKey(server, true)).toBe('http://127.0.0.1:3210 (development)')
})

test('a session the store cannot read means signing in again, and the sign-in replaces it', async () => {
  const { saved, calls, store } = memoryStore({ [server]: 'imapmcp_session=old' }, { readable: false })
  const { fetcher, sent } = recordingFetch([
    json({ user: null }),
    json({ ok: true }, [['set-cookie', `imapmcp_session=${token}; Path=/; HttpOnly`]]),
  ])
  const api = createApi(httpTransport({ baseUrl: server, fetch: fetcher, cookies: persistedCookies(memoryCookies(), store) }))
  await api.get('/api/auth/session')
  expect(sent[0]!.headers.cookie).toBe(noSessionCookie)
  await api.post('/api/auth/login', { body: { email: 'a@example.test', password: 'synthetic' } })
  await settle()
  expect(saved.get(server)).toBe(`imapmcp_session=${token}`)
  expect(calls).toEqual([`get ${server}`, `set ${server}`])
})

test('a sign-out right after a sign-in deletes what the sign-in saved', async () => {
  const order: string[] = []
  let release = () => {}
  const slowSave = new Promise<void>(resolve => { release = resolve })
  const store: KeyValueStore = {
    getItem: async () => null,
    async setItem(key) { await slowSave; order.push(`set ${key}`) },
    async removeItem(key) { order.push(`delete ${key}`) },
  }
  const cookies = persistedCookies(memoryCookies(), store)
  await cookies.restore(server)
  cookies.capture([`imapmcp_session=${token}; Path=/`])
  cookies.clear()
  release()
  await settle()
  expect(order).toEqual([`set ${server}`, `delete ${server}`])
})

test('the secure store reads and keeps nothing where the platform has none', async () => {
  const calls: string[] = []
  const native = (available: () => Promise<boolean>) => ({
    available,
    get: async (key: string) => { calls.push(`get ${key}`); return 'imapmcp_session=x' },
    set: async (key: string) => { calls.push(`set ${key}`) },
    delete: async (key: string) => { calls.push(`delete ${key}`) },
  })
  for (const none of [secureStore(native(async () => false)), secureStore(native(async () => { throw new Error('no D-Bus') }))]) {
    expect(await none.getItem(server)).toBe(null)
    await none.setItem(server, 'imapmcp_session=x')
    await none.removeItem(server)
  }
  expect(calls).toEqual([])
  const some = secureStore(native(async () => true))
  expect(await some.getItem(server)).toBe('imapmcp_session=x')
  await some.setItem(server, 'imapmcp_session=x')
  await some.removeItem(server)
  expect(calls).toEqual([`get ${server}`, `set ${server}`, `delete ${server}`])
})
