import { expect, test } from 'nsh/test'
import { ApiError, createApi } from '../api/client'
import { base64, httpDataUrl, httpTransport, memoryCookies, retryAfterMs, timedOut, unreachable } from '../api/http'

type Call = { url: string; method: string }

/** A fetch that answers from `replies` in turn: a Response, or an error to throw. */
function fakeFetch(replies: (Response | Error | (() => Promise<Response>))[]) {
  const calls: Call[] = []
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET' })
    const next = replies.shift()
    if (!next) throw new Error('no reply left')
    if (next instanceof Error) throw next
    return typeof next === 'function' ? next() : next
  }) as typeof fetch
  return { fetcher, calls }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

const caught = async (promise: Promise<unknown>) => { try { await promise } catch (error) { return error } return null }

test('turns a network failure into ApiError(0) and retries a GET once', async () => {
  const { fetcher, calls } = fakeFetch([new TypeError('Failed to fetch'), json([{ id: 1, accountId: 1 }])])
  const api = createApi(httpTransport({ baseUrl: 'http://backend.test', fetch: fetcher }))
  expect(await api.get('/api/folders')).toEqual([{ id: 1, accountId: 1 }])
  expect(calls.length).toBe(2)

  const failing = fakeFetch([new TypeError('Failed to fetch'), new TypeError('Failed to fetch')])
  const error = await caught(createApi(httpTransport({ baseUrl: '', fetch: failing.fetcher })).get('/api/status'))
  expect(error instanceof ApiError).toBe(true)
  expect((error as ApiError).status).toBe(0)
  expect((error as ApiError).message).toBe(unreachable)
  expect(failing.calls.length).toBe(2)
})

test('does not retry a write after a network failure', async () => {
  const { fetcher, calls } = fakeFetch([new TypeError('Failed to fetch'), json({ ok: true })])
  const error = await caught(createApi(httpTransport({ baseUrl: '', fetch: fetcher })).post('/api/sync', { body: { source: 'all' } }))
  expect((error as ApiError).status).toBe(0)
  expect(calls.length).toBe(1)
})

test('gives up a slow request with a timeout and does not retry it', async () => {
  let aborted = 0
  const slow = (async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { aborted++; reject(init.signal!.reason) })
  })) as typeof fetch
  const error = await caught(createApi(httpTransport({ baseUrl: '', fetch: slow, timeout: 20 })).get('/api/status'))
  expect((error as ApiError).status).toBe(0)
  expect((error as ApiError).message).toBe(timedOut)
  expect(aborted).toBe(1)
})

test('reads an empty JSON body as nothing', async () => {
  const { fetcher } = fakeFetch([new Response('', { status: 200, headers: { 'content-type': 'application/json' } }), new Response(null, { status: 204 })])
  const transport = httpTransport({ baseUrl: '', fetch: fetcher })
  const first = await transport({ method: 'post', path: '/api/auth/logout', params: {}, query: {} })
  expect(first.status).toBe(200)
  expect(first.body).toBeUndefined()
  const second = await transport({ method: 'delete', path: '/api/mcp/token', params: {}, query: {} })
  expect(second.status).toBe(204)
})

test('keeps the Problem body of an error response', async () => {
  const { fetcher } = fakeFetch([json({ message: 'Folder not found' }, 404)])
  const error = await caught(createApi(httpTransport({ baseUrl: '', fetch: fetcher })).get('/api/folders'))
  expect((error as ApiError).status).toBe(404)
  expect((error as ApiError).message).toBe('Folder not found')
})

test('honors Retry-After on a 429 for a GET', async () => {
  const waits: number[] = []
  const { fetcher, calls } = fakeFetch([json({ message: 'Slow down' }, 429, { 'retry-after': '2' }), json([])])
  const api = createApi(httpTransport({ baseUrl: '', fetch: fetcher, sleep: async ms => { waits.push(ms) } }))
  expect(await api.get('/api/tags')).toEqual([])
  expect(waits).toEqual([2000])
  expect(calls.length).toBe(2)

  // Too long a wait fails at once with the 429.
  const long = fakeFetch([json({ message: 'Slow down' }, 429, { 'retry-after': '120' })])
  const error = await caught(createApi(httpTransport({ baseUrl: '', fetch: long.fetcher, sleep: async () => {} })).get('/api/tags'))
  expect((error as ApiError).status).toBe(429)
  expect(retryAfterMs('Wed, 09 Dec 2026 10:00:05 GMT', Date.UTC(2026, 11, 9, 10, 0, 0))).toBe(5000)
  expect(retryAfterMs('soon')).toBeNull()
})

test('base64 matches the standard alphabet and padding', () => {
  const bytes = (text: string) => new Uint8Array([...text].map(c => c.charCodeAt(0)))
  expect(base64(bytes(''))).toBe('')
  expect(base64(bytes('f'))).toBe('Zg==')
  expect(base64(bytes('fo'))).toBe('Zm8=')
  expect(base64(bytes('foo'))).toBe('Zm9v')
  expect(base64(new Uint8Array([0xfb, 0xff]))).toBe('+/8=')
})

test('a native host fetches an image route as a data: URL with the session cookie', async () => {
  let sent: Record<string, string> = {}
  const fetcher = (async (_input: string | URL | Request, init?: RequestInit) => {
    sent = init?.headers as Record<string, string>
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'content-type': 'image/png' } })
  }) as typeof fetch
  const cookies = memoryCookies()
  cookies.capture(['imapmcp_session=synthetic; Path=/; HttpOnly'])
  const url = await httpDataUrl({ baseUrl: 'http://127.0.0.1:4173', cookies, fetch: fetcher })('/api/mail/1/card-image/a')
  expect(url).toBe('data:image/png;base64,iVBORw==')
  expect(sent.cookie).toBe('imapmcp_session=synthetic')
  const failing = (async () => new Response('', { status: 404 })) as unknown as typeof fetch
  await expect(httpDataUrl({ baseUrl: '', fetch: failing })('/x')).rejects.toThrow()
})

test('normalizes mid-body stream errors to ApiError(0) and clears cookies across hosts', async () => {
  const brokenBody = {
    status: 200,
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => { throw new TypeError('Stream interrupted') },
  } as unknown as Response
  const transport = httpTransport({ baseUrl: '', fetch: (async () => brokenBody) as typeof fetch })
  const bodyError = await caught(transport({ method: 'post', path: '/api/sync', params: {}, query: {} }))
  expect(bodyError instanceof ApiError).toBe(true)
  expect((bodyError as ApiError).status).toBe(0)
  expect((bodyError as ApiError).message).toBe(unreachable)

  const sentCookies: string[] = []
  const fetcher = (async (_input: string | URL | Request, init?: RequestInit) => {
    sentCookies.push((init?.headers as Record<string, string>).cookie ?? '')
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'application/octet-stream' } })
  }) as typeof fetch
  const cookies = memoryCookies()
  cookies.capture(['imapmcp_session=first'])
  await httpDataUrl({ baseUrl: 'http://one.test', cookies, fetch: fetcher })('/a')
  await httpDataUrl({ baseUrl: 'http://two.test', cookies, fetch: fetcher })('/b')
  expect(sentCookies).toEqual(['imapmcp_session=first', 'postroom_no_session=1'])
})
