// The native transport's session (api/http.ts `cookies`): the cookie stays in memory, goes out as a
// Cookie header, writes carry the server's Origin, and the platform's cookie jar is left out.
import { expect, test } from 'nsh/test'
import { createApi } from '../api/client'
import { httpTransport, memoryCookies, noSessionCookie } from '../api/http'
import { devSessionKey, persistedCookies } from '../platform/devSession'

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

test('a development session survives a restart and sign-out forgets it', async () => {
  const saved = new Map<string, string>()
  const store = {
    getItem: async (key: string) => saved.get(key) ?? null,
    setItem: async (key: string, value: string) => { saved.set(key, value) },
    removeItem: async (key: string) => { saved.delete(key) },
  }
  const first = persistedCookies(memoryCookies(), store)
  await first.ready
  first.scope?.('http://127.0.0.1:3210')
  first.capture(['imapmcp_session=abc; Path=/; HttpOnly'])
  await Promise.resolve()
  expect(JSON.parse(saved.get(devSessionKey)!)).toEqual({ base: 'http://127.0.0.1:3210', header: 'imapmcp_session=abc' })

  const next = persistedCookies(memoryCookies(), store)
  await next.ready
  expect(next.header()).toBe('imapmcp_session=abc')
  expect(next.matches?.('http://127.0.0.1:3210')).toBe(true)

  next.capture(['imapmcp_session=; Max-Age=0'])
  await Promise.resolve()
  expect(saved.has(devSessionKey)).toBe(false)

  saved.set(devSessionKey, 'not json')
  const broken = persistedCookies(memoryCookies(), store)
  await broken.ready
  expect(broken.header()).toBe('')
})
