import { afterEach, describe, expect, it, vi } from 'vitest'
import receiveReport from '../server/api/csp-report.post'
import { requestEvent } from './helpers/http'
import { authDb, digest } from '../server/lib/accounts'

const details = {
  'effective-directive': 'img-src',
  'blocked-uri': 'https://private.example.test/mail?ticket=secret',
  'document-uri': 'https://postroom.test/mail/1?subject=private',
  'script-sample': 'Private message',
}
function submission(body: string, type = 'application/csp-report') {
  const event = requestEvent(
    new Request('https://postroom.test/api/csp-report', {
      method: 'POST',
      headers: { 'content-type': type },
    }),
  )
  event.node.req.push(Buffer.from(body))
  event.node.req.push(null)
  return event
}

afterEach(() => vi.restoreAllMocks())
describe('CSP reports', () => {
  it('only logs a known directive and a fixed resource category', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const event = submission(JSON.stringify({ 'csp-report': details }))
    await receiveReport(event)
    expect(event.node.res.statusCode).toBe(204)
    expect(warn).toHaveBeenCalledExactlyOnceWith('[csp]', 'img-src', 'resource')
  })
  it('rejects unknown directives, malformed reports and oversized bodies', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const body = JSON.stringify({ 'csp-report': { ...details, 'effective-directive': 'private mail' } })
    await expect(receiveReport(submission(body))).rejects.toMatchObject({ statusCode: 400 })
    await expect(receiveReport(submission('invalid'))).rejects.toMatchObject({ statusCode: 400 })
    await expect(receiveReport(submission('x'.repeat(16_385)))).rejects.toMatchObject({ statusCode: 413 })
    await expect(receiveReport(submission(body, 'text/plain'))).rejects.toMatchObject({ statusCode: 415 })
    expect(warn).not.toHaveBeenCalled()
  })
  it('limits a network address to sixty reports per minute', async () => {
    await authDb().prepare('DELETE FROM login_attempts WHERE key=?').run(digest('csp-report:local'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const body = JSON.stringify({ 'csp-report': details })
    for (let i = 0; i < 60; i++) await receiveReport(submission(body))
    await expect(receiveReport(submission(body))).rejects.toMatchObject({ statusCode: 429 })
    expect(warn).toHaveBeenCalledTimes(60)
  })
})
