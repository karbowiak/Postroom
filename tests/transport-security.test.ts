import type { NuxtConfig } from 'nuxt/schema'
import { describe, expect, it, vi } from 'vitest'
import { applyTransportSecurity } from '../server/middleware/security'
import { requestEvent, responseHeader } from './helpers/http'

const deployment = vi.hoisted(() => ({ origin: '' }))
vi.mock('../server/lib/config', async importOriginal => ({
  ...(await importOriginal<typeof import('../server/lib/config')>()),
  get publicUrl() {
    return deployment.origin
  },
}))

describe('Transport security', () => {
  it.each([
    ['https://postroom.example.test', 'http', 'max-age=31536000'],
    ['http://127.0.0.1:3033', 'https', ''],
  ])('uses the configured origin %s independently of forwarded protocol %s', (origin, protocol, expected) => {
    deployment.origin = origin!
    const event = requestEvent(
      new Request('http://127.0.0.1/', { headers: { 'X-Forwarded-Proto': protocol! } }),
    )
    applyTransportSecurity(event)
    expect(responseHeader(event, 'Strict-Transport-Security')).toBe(expected)
  })
  it.each([
    [true, 'https://postroom.example.test', 'max-age=31536000'],
    [true, 'http://127.0.0.1:3033', undefined],
    [false, 'https://postroom.example.test', undefined],
  ] as const)('configures static development headers for dev=%s and %s', async (dev, origin, expected) => {
    vi.stubEnv('PUBLIC_URL', origin)
    try {
      const { default: config } = await vi.importActual<{ default: NuxtConfig }>('../nuxt.config')
      const headers: Record<string, string> = {}
      const configure = config.hooks?.['nitro:config']
      if (typeof configure !== 'function') throw new Error('Missing Nitro configuration hook')
      await configure({ dev, routeRules: { '/**': { headers } } })
      expect(headers['Strict-Transport-Security']).toBe(expected)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
