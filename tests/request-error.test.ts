import { describe, expect, it } from 'vitest'
import { requestErrorMessage, requestErrorStatus } from '../app/utils/request-error'

describe('Request error feedback', () => {
  it('prefers the API message and only includes a native message when explicitly requested', () => {
    const error = { data: { message: 'This draft changed. Reopen it.' }, message: 'HTTP 409 at /private/url' }
    expect(requestErrorMessage(error, 'Try again.')).toBe(error.data.message)
    expect(requestErrorMessage(new Error('Network failure'), 'Try again.')).toBe('Try again.')
    expect(requestErrorMessage(new Error('File read failed'), 'Try again.', true)).toBe('File read failed')
  })
  it('shows validation feedback and safely reads response status from unknown failures', () => {
    expect(
      requestErrorMessage(
        { data: { message: 'Invalid input', data: { issues: [{ message: 'Choose a model.' }] } } },
        'Try again.',
      ),
    ).toBe('Choose a model.')
    expect(requestErrorStatus({ statusCode: 401 })).toBe(401)
    expect(requestErrorStatus({ status: 409 })).toBe(409)
    for (const error of [null, undefined, 42, 'offline', { statusCode: '401' }]) {
      expect(requestErrorStatus(error)).toBeUndefined()
    }
  })

  it.each([null, undefined, 42, 'failed', {}, { data: { message: 123 } }, { data: { message: '  ' } }])(
    'falls back for unknown or malformed errors: %j',
    error => expect(requestErrorMessage(error, 'Try again.')).toBe('Try again.'),
  )
})
