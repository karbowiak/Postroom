import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { config } from '../server/lib/config'
import {
  assertServerHost,
  providerFetch,
  providerUrl,
  resolvedServerAddresses,
  serverLookup,
} from '../server/lib/outbound-servers'
const dns = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup: dns.lookup }))
const original = config.POSTROOM_PRIVATE_SERVERS
let server: Server | undefined
afterEach(async () => {
  config.POSTROOM_PRIVATE_SERVERS = original
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()))
  server = undefined
})
describe('User-configured outbound servers', () => {
  it('rejects private literals, reserved ranges, unsafe URLs and insecure public DAV', () => {
    config.POSTROOM_PRIVATE_SERVERS = ''
    for (const host of [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '0.0.0.0',
      '[::1]',
      '::ffff:127.0.0.1',
      'localhost',
      'service.internal',
    ]) {
      expect(() => assertServerHost(host, new Set())).toThrow()
    }
    for (const url of [
      'http://public.example.test',
      'https://user:secret@public.example.test',
      'https://public.example.test/?token=secret',
      'https://public.example.test/#token',
      'file:///etc/passwd',
    ]) {
      expect(() => providerUrl(url)).toThrow()
    }
  })
  it('rejects mixed public/private DNS answers inside the actual socket lookup', async () => {
    dns.lookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ])
    await expect(resolvedServerAddresses('public.example.test')).rejects.toThrow(/private/)
    const result = await new Promise<unknown>(
      resolve => void serverLookup('public.example.test', { family: 0, hints: 0 }, error => resolve(error)),
    )
    expect(result).toMatchObject({ statusCode: 400 })
    dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    expect(await resolvedServerAddresses('public.example.test')).toEqual([
      { address: '93.184.216.34', family: 4 },
    ])
  })
  it('permits private endpoints only with the operator’s explicit hostname allowlist', async () => {
    config.POSTROOM_PRIVATE_SERVERS = 'dav.internal'
    dns.lookup.mockResolvedValue([{ address: '10.1.2.3', family: 4 }])
    expect(await resolvedServerAddresses('dav.internal')).toEqual([{ address: '10.1.2.3', family: 4 }])
    expect(providerUrl('http://dav.internal/dav').hostname).toBe('dav.internal')
    await expect(resolvedServerAddresses('other.example.test')).rejects.toThrow(/private/)
  })
  it('follows same-origin discovery, preserves DAV bodies and blocks credential-bearing cross-origin redirects', async () => {
    config.POSTROOM_PRIVATE_SERVERS = '127.0.0.1'
    const calls: {
      path: string
      method: string
      authorization: string
      body: string
      length?: string
    }[] = []
    server = createServer(async (request, response) => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      calls.push({
        path: request.url!,
        method: request.method!,
        authorization: request.headers.authorization || '',
        body: Buffer.concat(chunks).toString(),
        length: request.headers['content-length'],
      })
      if (request.url === '/external') response.writeHead(302, { Location: 'https://other.example.test/dav' })
      else if (request.url === '/discovery') response.writeHead(307, { Location: '/dav' })
      else response.writeHead(207, { 'Content-Type': 'application/xml', 'Set-Cookie': 'untrusted=1' })
      response.end('<multistatus/>')
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const request = providerFetch(base)
    const result = await request(`${base}/discovery`, {
      method: 'PROPFIND',
      headers: { Authorization: 'Basic fixture' },
      body: '<propfind/>',
    })
    expect(result.status).toBe(207)
    expect(await result.text()).toBe('<multistatus/>')
    expect(result.headers.get('set-cookie')).toBeNull()
    expect(calls.map(call => call.body)).toEqual(['<propfind/>', '<propfind/>'])
    expect(calls.map(call => call.length)).toEqual(['11', '11'])
    const manual = await request(`${base}/discovery`, { method: 'PROPFIND', redirect: 'manual' })
    expect(manual.status).toBe(307)
    expect(manual.headers.get('location')).toBe('/dav')
    await expect(
      request(`${base}/external`, { headers: { Authorization: 'Basic fixture' } }),
    ).rejects.toThrow(/different host/)
    await expect(request(`${base}/discovery`, { method: 'DELETE', redirect: 'error' })).rejects.toThrow(
      /redirected/,
    )
    expect(calls).toHaveLength(5)
  })
})
