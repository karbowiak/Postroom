// The HTTP transport: requests go to a running Postroom backend. On the web, the browser session
// cookie authenticates same-origin requests. A native host passes `cookies` (memoryCookies, saved
// in the platform's secure store by platform/savedSession.ts): the transport tracks the active
// session cookie and sends it as an explicit Cookie header, which overrides the platform jar's, and
// every write carries the server's origin as `Origin`, which the backend checks against
// POSTROOM_PUBLIC_URL (NOTES.md, API mode follow-ups). nsh's native fetch also saves each Set-Cookie
// to the platform cookie jar, on macOS on disk, despite `credentials: 'omit'` (see NOTES.md for the
// repro); the explicit header decides what is sent.
//
// Each request has a time limit. A request that cannot reach the server fails as ApiError(0) with
// a message the UI can show, not a bare TypeError. A GET (idempotent) is sent once more after a
// network failure, and after a 429 or 503 once its Retry-After passes (at most `maxRetryAfter`).
import { ApiError, requestUrl } from './client'
import type { Transport } from './client'

export interface HttpOptions {
  /** The backend origin, e.g. `http://127.0.0.1:3010`. Empty for same-origin requests on the web. */
  baseUrl: string
  /** Milliseconds before a request is given up (default 30 s). */
  timeout?: number
  /** The longest Retry-After, in ms, a GET waits for before it is sent again (default 10 s); longer ones fail at once. */
  maxRetryAfter?: number
  /**
   * The active session cookie, tracked in memory (native hosts; platform/savedSession.ts keeps it
   * between launches): sent as an explicit Cookie header
   * (overriding the platform jar's) and updated from each response's Set-Cookie. The platform still
   * stores that Set-Cookie in its jar (nsh ignores `credentials: 'omit'`), so this decides what is
   * sent, not what is kept. Writes also carry `Origin` (the origin of `baseUrl`).
   */
  cookies?: SessionCookies
  /** The fetch to use; tests pass their own. */
  fetch?: typeof fetch
  /** How a retry waits; tests pass their own. */
  sleep?: (ms: number) => Promise<void>
}

export const unreachable = 'Could not reach the server'
export const timedOut = 'The server took too long to answer'

/** Milliseconds a Retry-After header asks for: seconds, or an HTTP date. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()) {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isNaN(date) ? null : Math.max(0, date - now)
}

/** A session cookie store in memory: what `Set-Cookie` sets, as a `Cookie` header. */
export interface SessionCookies {
  /** The Cookie header for the next request, '' when there is none. */
  header(): string
  /** Takes the Set-Cookie lines of a response; one with `Max-Age=0`, a past `Expires` or no value removes its cookie. */
  capture(setCookies: readonly string[]): void
  clear(): void
  /**
   * Settles once the session saved for `baseUrl` is restored (platform/savedSession.ts); each request
   * waits for it.
   */
  restore?(baseUrl: string): Promise<void>
}

export function memoryCookies(now: () => number = Date.now): SessionCookies & {
  scope?(baseUrl: string): void
  matches?(baseUrl: string): boolean
} {
  const jar = new Map<string, string>()
  let cookieBase: string | null = null
  return {
    header: () => [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
    capture(lines) {
      for (const line of lines) {
        const [pair = '', ...attributes] = line.split(';')
        const split = pair.indexOf('=')
        if (split <= 0) continue
        const name = pair.slice(0, split).trim()
        const value = pair.slice(split + 1).trim()
        const ended = attributes.some(attribute => {
          const [key = '', raw = ''] = attribute.split('=').map(part => part.trim())
          if (/^max-age$/i.test(key)) return Number(raw) <= 0
          if (/^expires$/i.test(key)) return Date.parse(raw) <= now()
          return false
        })
        if (ended || !value) jar.delete(name)
        else jar.set(name, value)
      }
    },
    clear: () => jar.clear(),
    scope(baseUrl: string) {
      if (cookieBase !== null && cookieBase !== baseUrl) jar.clear()
      cookieBase = baseUrl
    },
    matches(baseUrl: string) {
      return cookieBase === null || cookieBase === baseUrl
    },
  }
}

/**
 * The Cookie header a native request without a session sends. nsh's native fetch keeps Set-Cookie in
 * the platform's cookie jar even with `credentials: 'omit'` (on macOS it is saved to disk) and adds
 * the jar's cookie to a request that has none; an explicit Cookie header replaces it. So a native
 * request always names its cookie: the in-memory session, or this one, which the backend ignores.
 */
export const noSessionCookie = 'postroom_no_session=1'

/** The origin of a base URL, '' for a relative (same-origin) one. */
export function originOf(baseUrl: string) {
  try { return new URL(baseUrl).origin } catch { return '' }
}

function classifyFetchError(error: unknown) {
  const reason = (error as { name?: string } | null)?.name
  return reason === 'TimeoutError' || reason === 'AbortError' ? timedOut : unreachable
}

function prepareCookies(cookies: SessionCookies | undefined, base: string) {
  if (!cookies) return
  const scoped = cookies as SessionCookies & { scope?: (baseUrl: string) => void }
  scoped.scope?.(base)
}

export function httpTransport(options: HttpOptions): Transport {
  const send = options.fetch ?? ((input, init) => fetch(input, init))
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const timeout = options.timeout ?? 30_000
  const maxRetryAfter = options.maxRetryAfter ?? 10_000

  const { cookies } = options
  // The server the cookies came from when a caller passes a custom SessionCookies without scope().
  let cookieBase: string | null = null

  return async request => {
    const method = request.method.toUpperCase()
    const base = options.baseUrl
    const headers: Record<string, string> = { accept: 'application/json' }
    if (request.body !== undefined) headers['content-type'] = 'application/json'
    if (cookies) {
      await cookies.restore?.(base)
      const scoped = cookies as SessionCookies & { scope?: (b: string) => void; matches?: (b: string) => boolean }
      if (scoped.scope) prepareCookies(cookies, base)
      else if (cookieBase !== null && cookieBase !== base) { cookies.clear(); cookieBase = base }
      else cookieBase = base
      headers.cookie = cookies.header() || noSessionCookie
      const origin = originOf(base)
      if (origin && method !== 'GET' && method !== 'HEAD') headers.origin = origin
    }
    const url = base + requestUrl(request)
    const body = request.body === undefined ? undefined : JSON.stringify(request.body)

    for (let attempt = 0; ; attempt++) {
      const canRetry = method === 'GET' && attempt === 0
      let response: Response
      let text: string
      try {
        response = await send(url, {
          method, headers, body, credentials: cookies ? 'omit' : 'include', signal: AbortSignal.timeout(timeout),
        })
        if ((response.status === 429 || response.status === 503) && canRetry) {
          const wait = retryAfterMs(response.headers.get('retry-after'))
          if (wait !== null && wait <= maxRetryAfter) {
            await sleep(wait)
            continue
          }
        }
        if (cookies) {
          const scoped = cookies as SessionCookies & { scope?: (b: string) => void; matches?: (b: string) => boolean }
          if (scoped.matches ? scoped.matches(base) : scoped.scope || cookieBase === base) cookies.capture(response.headers.getSetCookie?.() ?? [])
        }
        text = await response.text()
      } catch (error) {
        const message = classifyFetchError(error)
        // A timeout is not retried: the server may still be working on it.
        if (canRetry && message === unreachable) continue
        throw new ApiError(0, { message })
      }
      const type = response.headers.get('content-type') ?? ''
      // An empty body (204, or 200 with no content) parses as nothing, not as a JSON error.
      let parsed: unknown = text
      if (type.includes('json')) {
        if (!text.trim()) parsed = undefined
        else {
          try { parsed = JSON.parse(text) } catch {
            if (response.ok) throw new ApiError(response.status, { message: 'The server sent a response that could not be read' })
          }
        }
      }
      const responseHeaders: Record<string, string> = {}
      response.headers.forEach((value, name) => { if (name.toLowerCase() !== 'set-cookie') responseHeaders[name.toLowerCase()] = value })
      return { status: response.status, body: parsed, headers: responseHeaders }
    }
  }
}

/**
 * Fetches a binary route (a card thumbnail, an attachment) with its media type, for native hosts,
 * whose `Image` and `openUrl` carry no session cookie. It sends the in-memory session cookie as the
 * JSON transport does, under the same time limit. Errors are ApiErrors.
 */
export function httpBytes(options: Pick<HttpOptions, 'baseUrl' | 'cookies' | 'timeout' | 'fetch'>) {
  const send = options.fetch ?? ((input, init) => fetch(input, init))
  return async (path: string) => {
    const headers: Record<string, string> = {}
    if (options.cookies) {
      await options.cookies.restore?.(options.baseUrl)
      prepareCookies(options.cookies, options.baseUrl)
      headers.cookie = options.cookies.header() || noSessionCookie
    }
    let response: Response
    let buffer: ArrayBuffer
    try {
      response = await send(options.baseUrl + path, {
        headers, credentials: options.cookies ? 'omit' : 'include', signal: AbortSignal.timeout(options.timeout ?? 30_000),
      })
      if (!response.ok) throw new ApiError(response.status, { message: `The server answered ${response.status}` })
      buffer = await response.arrayBuffer()
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError(0, { message: classifyFetchError(error) })
    }
    const type = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim()
    return { type, bytes: new Uint8Array(buffer) }
  }
}

/** The same fetch as a `data:` URL, which `Image` and `WebView` show. */
export function httpDataUrl(options: Pick<HttpOptions, 'baseUrl' | 'cookies' | 'timeout' | 'fetch'>) {
  const bytes = httpBytes(options)
  return async (path: string) => {
    const file = await bytes(path)
    return `data:${file.type};base64,${base64(file.bytes)}`
  }
}

const base64Digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Standard base64, without relying on `btoa` (not every host has it). */
export function base64(bytes: Uint8Array) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!, b = bytes[i + 1], c = bytes[i + 2]
    out += base64Digits[a >> 2]! + base64Digits[((a & 3) << 4) | ((b ?? 0) >> 4)]!
      + (b === undefined ? '=' : base64Digits[((b & 15) << 2) | ((c ?? 0) >> 6)]!)
      + (c === undefined ? '=' : base64Digits[c & 63]!)
  }
  return out
}
