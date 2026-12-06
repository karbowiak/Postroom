import { afterEach, describe, expect, it, vi } from 'vitest'
import { issueFrame, takeFrame } from '../server/lib/mail-render/frame-delivery'

const frame = {
  accountId: 'alice',
  sessionHash: 'session',
  messageId: 7,
  document: '<p>Hello</p>',
  external: false,
}
function ticket() {
  return new URL(issueFrame(frame), 'https://postroom.test').searchParams.get('t')
}

afterEach(() => vi.useRealTimers())
describe('Mail document tickets', () => {
  it('binds a document to its account, message and consent, then consumes it once', () => {
    const key = ticket()
    expect(takeFrame(key, 7, 'bob')).toBeUndefined()
    expect(takeFrame(key, 8, 'alice')).toBeUndefined()
    expect(takeFrame(key, 7, 'alice')).toMatchObject(frame)
    expect(takeFrame(key, 7)).toBeUndefined()
  })
  it('accepts a credentialless navigation and rejects missing and malformed tickets', () => {
    for (const key of [null, '', 'other', ['x']]) expect(takeFrame(key, 7)).toBeUndefined()
    expect(takeFrame(ticket(), 7)).toMatchObject(frame)
  })
  it('expires at sixty seconds even before the cleanup timer runs', () => {
    vi.useFakeTimers()
    const first = ticket()
    const second = ticket()
    vi.setSystemTime(Date.now() + 59_999)
    expect(takeFrame(first, 7)).toMatchObject(frame)
    vi.setSystemTime(Date.now() + 1)
    expect(takeFrame(second, 7)).toBeUndefined()
  })
})
