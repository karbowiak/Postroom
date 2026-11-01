import { lookup } from 'node:dns/promises'
import { isIP, type LookupFunction } from 'node:net'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'
import { createError } from 'h3'
import { config } from './config'
import { publicAddress } from './mail-render/external'
import { serverHost } from './server-identity'
function privateServers() {
  const configured = [config.IMAP_HOST, ...(config.POSTROOM_PRIVATE_SERVERS || '').split(',')]
  if (config.NEXTCLOUD_URL) configured.push(new URL(config.NEXTCLOUD_URL).hostname)
  return new Set(configured.filter(Boolean).map(host => serverHost(host)))
}
export function assertServerHost(host: string, allowed = privateServers()) {
  const normalized = serverHost(host)
  if (
    !allowed.has(normalized) &&
    (normalized === 'localhost' ||
      /\.(?:localhost|local|internal|lan|home)$/i.test(normalized) ||
      (isIP(normalized) && !publicAddress(normalized)))
  ) {
    throw createError({
      statusCode: 400,
      message:
        'Private network servers must be enabled by the Postroom operator with POSTROOM_PRIVATE_SERVERS.',
    })
  }
  return normalized
}
export async function resolvedServerAddresses(host: string) {
  const normalized = assertServerHost(host)
  const addresses = isIP(normalized)
    ? [{ address: normalized, family: isIP(normalized) }]
    : await lookup(normalized, { all: true })
  if (
    !addresses.length ||
    (!privateServers().has(normalized) && addresses.some(row => !publicAddress(row.address)))
  ) {
    throw createError({
      statusCode: 400,
      message: 'This server resolves to a private or reserved network address.',
    })
  }
  return addresses
}
// Validate inside the actual socket DNS lookup, so a check followed by a second
// DNS lookup cannot be used to rebind a public hostname to an internal service.
export const serverLookup: LookupFunction = async (host, options, callback) => {
  void resolvedServerAddresses(host)
    .then(addresses => {
      if (options.all) callback(null, addresses)
      else callback(null, addresses[0]!.address, addresses[0]!.family)
    })
    .catch(error => callback(error as NodeJS.ErrnoException, '', 0))
}
export function providerUrl(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw createError({ statusCode: 400, message: 'Enter a valid server URL.' })
  }
  const host = assertServerHost(url.hostname)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw createError({
      statusCode: 400,
      message: 'Use an HTTP(S) server URL without embedded credentials, queries or fragments.',
    })
  }
  if (url.protocol !== 'https:' && !privateServers().has(host)) {
    throw createError({ statusCode: 400, message: 'Public groupware servers require HTTPS.' })
  }
  return url
}
function responseHeaders(headers: import('node:http').IncomingHttpHeaders) {
  const result = new Headers()
  for (const [name, value] of Object.entries(headers)) {
    if (name === 'set-cookie' || value === undefined) continue
    for (const part of Array.isArray(value) ? value : [value]) result.append(name, part)
  }
  return result
}
async function requestProvider(request: Request): Promise<Response> {
  const url = providerUrl(request.url)
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined
  if (body && body.length > 10 * 1024 * 1024) {
    throw createError({ statusCode: 413, message: 'DAV request exceeds 10 MB.' })
  }
  return new Promise((resolve, reject) => {
    const connect = url.protocol === 'https:' ? httpsRequest : httpRequest
    const outgoing = connect(
      url,
      {
        method: request.method,
        // PHP/FastCGI DAV deployments may discard chunked PROPFIND/REPORT bodies.
        // We already buffer the payload, so send its exact byte length.
        headers: {
          ...Object.fromEntries(request.headers),
          ...(body ? { 'content-length': String(body.length) } : {}),
        },
        lookup: serverLookup,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
      },
      incoming => {
        const chunks: Buffer[] = []
        let size = 0
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 50 * 1024 * 1024) {
            incoming.destroy(
              createError({ statusCode: 413, message: 'DAV response exceeds 50 MB. Use a narrower report.' }),
            )
          } else {
            chunks.push(chunk)
          }
        })
        incoming.on('error', reject)
        incoming.on('end', () => {
          const status = incoming.statusCode || 502
          const response = new Response(
            [204, 205, 304].includes(status) || request.method === 'HEAD' ? null : Buffer.concat(chunks),
            { status, headers: responseHeaders(incoming.headers) },
          )
          Object.defineProperty(response, 'url', { value: url.href })
          resolve(response)
        })
      },
    )
    outgoing.on('error', reject)
    if (body) outgoing.write(body)
    outgoing.end()
  })
}
export function providerFetch(base: string) {
  const origin = providerUrl(base).origin
  const guarded = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    let request = new Request(input, init)
    for (let redirects = 0; redirects <= 3; redirects++) {
      if (providerUrl(request.url).origin !== origin) {
        throw createError({
          statusCode: 400,
          message:
            'DAV discovery redirected to a different host. Enter the provider’s direct server URL instead.',
        })
      }
      const response = await requestProvider(request.clone())
      const location = response.headers.get('location')
      if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return response
      if (request.redirect === 'error') {
        throw createError({
          statusCode: 400,
          message: 'DAV operation redirected. Refresh discovery before retrying.',
        })
      }
      const target = new URL(location, request.url)
      if (providerUrl(target.href).origin !== origin) {
        throw createError({
          statusCode: 400,
          message:
            'DAV discovery redirected to a different host. Enter the provider’s direct server URL instead.',
        })
      }
      // tsdav requests manual redirects while discovering the DAV root. It needs
      // the original Location header, not the final resource's response body.
      if (request.redirect === 'manual') return response
      const method =
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && request.method === 'POST')
          ? 'GET'
          : request.method
      request = new Request(target, {
        method,
        headers: request.headers,
        signal: request.signal,
        body: ['GET', 'HEAD'].includes(method) ? undefined : await request.arrayBuffer(),
      })
    }
    throw createError({ statusCode: 400, message: 'Too many DAV redirects.' })
  }
  return Object.assign(guarded, { preconnect: () => {} })
}
