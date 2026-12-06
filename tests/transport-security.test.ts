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
})
