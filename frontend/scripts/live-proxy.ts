// A disposable same-origin proxy for trying the web build against a local backend (development only;
// not for production). It serves a static web build (`nsh package --target web ApiApp.tsx`) with
// the route fallback, and forwards the backend's paths to a Rust server on loopback: /api, /live
// (WebSocket), /v1, /mcp, /docs, /openapi.json, /oauth*, /.well-known and POST /. Cookies and
// Origin pass through unchanged, so the backend's POSTROOM_PUBLIC_URL must be this proxy's origin.
//
//   bun scripts/live-proxy.ts --root <package dir> --upstream http://127.0.0.1:<backend port> [--port 4173]
//
// It binds 127.0.0.1 only and logs method, path and status: no headers, cookies or bodies
// (LIVE_PROXY_QUERIES=1 adds query strings, which can hold search text).
import { existsSync, statSync } from 'node:fs'
import { join, normalize, resolve, sep } from 'node:path'
import type { ServerWebSocket } from 'bun'

function option(name: string, fallback?: string) {
  const index = process.argv.indexOf(`--${name}`)
  const value = index >= 0 ? process.argv[index + 1] : fallback
  if (value === undefined) {
    console.error(`Usage: bun scripts/live-proxy.ts --root <dir> --upstream <http://127.0.0.1:port> [--port 4173]`)
    process.exit(2)
  }
  return value
}

const root = resolve(option('root'))
const upstream = new URL(option('upstream'))
const port = Number(option('port', '4173'))
if (!['127.0.0.1', 'localhost', '[::1]'].includes(upstream.hostname)) {
  console.error('The upstream must be a backend on loopback.')
  process.exit(2)
}

const backendPath = (method: string, path: string) =>
  /^\/(api|v1|mcp|docs|oauth[^/]*|\.well-known)(\/|$)/.test(path) || path === '/live' || path === '/openapi.json'
  || (path === '/' && method === 'POST')

/** Hop-by-hop and host headers are not forwarded; everything else (Cookie, Origin) is. */
const dropped = new Set(['host', 'connection', 'keep-alive', 'upgrade', 'proxy-connection', 'transfer-encoding', 'te', 'trailer'])

async function forward(request: Request, url: URL) {
  const headers = new Headers()
  request.headers.forEach((value, name) => { if (!dropped.has(name)) headers.append(name, value) })
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
  const response = await fetch(new URL(url.pathname + url.search, upstream), {
    method: request.method, headers, body: hasBody ? await request.arrayBuffer() : undefined,
    redirect: 'manual', decompress: false,
  } as RequestInit)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** A file of the build, or index.html (with a base, so its relative URLs work from a deep route). */
async function serveStatic(url: URL) {
  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    return new Response('Bad request', { status: 400 })
  }
  const path = normalize(pathname).replace(/^(\.\.[/\\])+/, '')
  const file = resolve(root, path.replace(/^[/\\]+/, ''))
  if ((file === root || file.startsWith(root + sep)) && existsSync(file) && statSync(file).isFile() && !file.endsWith('index.html')) {
    return new Response(Bun.file(file))
  }
  const html = (await Bun.file(join(root, 'index.html')).text()).replace('<head>', '<head>\n<base href="/">')
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}

type Relay = { socket: WebSocket; early: (string | Buffer)[]; client?: ServerWebSocket<Relay> }

/** Close codes an endpoint may send: 1005 and 1006 only describe a close (none given, or a dropped connection). */
const sendable = (code: number) => code === 1005 || code === 1006 ? 1000 : code

/**
 * Opens the backend's /live first, with the browser's Cookie and Origin as they came, so a refused
 * handshake (401, 403) is refused to the browser too, which reports it as 1006 as it would without
 * the proxy. Messages that arrive before the browser's side is open wait in `early`.
 */
function openUpstream(target: string, headers: Record<string, string>) {
  return new Promise<Relay | null>(resolve => {
    // Bun's WebSocket client takes handshake headers.
    const socket = new WebSocket(target, { headers } as unknown as string[])
    const relay: Relay = { socket, early: [] }
    socket.onopen = () => resolve(relay)
    socket.onerror = () => resolve(null)
    socket.onmessage = event => relay.client ? relay.client.send(event.data as string) : relay.early.push(event.data as string)
    socket.onclose = event => {
      resolve(null)
      console.log(`/live closed by the backend (${event.code})`)
      relay.client?.close(sendable(event.code), event.reason)
    }
  })
}

const server = Bun.serve<Relay, never>({
  hostname: '127.0.0.1',
  port,
  async fetch(request, bun) {
    const url = new URL(request.url)
    let status = 0
    try {
      if (url.pathname === '/live' && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        const headers: Record<string, string> = {}
        for (const name of ['cookie', 'origin', 'user-agent']) {
          const value = request.headers.get(name)
          if (value !== null) headers[name] = value
        }
        const target = new URL('/live' + url.search, upstream)
        target.protocol = 'ws:'
        const relay = await openUpstream(target.href, headers)
        if (!relay) {
          status = 403
          return new Response('The backend refused the live connection', { status })
        }
        if (bun.upgrade(request, { data: relay })) { status = 101; return }
        relay.socket.close()
        status = 400
        return new Response('WebSocket upgrade failed', { status })
      }
      const response = backendPath(request.method, url.pathname) ? await forward(request, url) : await serveStatic(url)
      status = response.status
      return response
    } catch {
      status = 502
      return new Response('The backend did not answer', { status })
    } finally {
      console.log(`${request.method} ${url.pathname}${process.env.LIVE_PROXY_QUERIES ? url.search : ''} ${status}`)
    }
  },
  websocket: {
    open(client) {
      client.data.client = client
      for (const message of client.data.early.splice(0)) client.send(message)
    },
    message(client, message) {
      client.data.socket.send(message)
    },
    close(client, code) {
      client.data.client = undefined
      client.data.socket.close(sendable(code))
    },
  },
})

console.log(`READY proxy=http://${server.hostname}:${server.port} upstream=${upstream.origin} root=${root}`)
