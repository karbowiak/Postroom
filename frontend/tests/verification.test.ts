// The confirmation step of the workspace's API (state/verification.ts), without the UI.
import { expect, test } from 'nsh/test'
import { ApiError, createApi } from '../api/client'
import { needsVerification } from '../api/errors'
import { createVerification, watchVerification } from '../state/verification'

const refused = { message: 'Confirm it\'s you to make this change.', code: 'verification-required' }
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

function server() {
  const state = { proved: false, calls: 0 }
  const api = createApi(async request => {
    if (request.path === '/api/admin/users') return { status: 403, body: { message: 'Administrators only.' } }
    state.calls++
    return state.proved
      ? { status: 200, body: { token: 'prt_synthetic_token', scopes: ['mail.read'] } }
      : { status: 403, body: refused }
  })
  return { api, state }
}

test('a refused change asks once, and every waiting request goes again after the proof', async () => {
  const { api, state } = server()
  const verification = createVerification()
  const watched = watchVerification(api, verification.ask)
  const first = watched.post('/api/mcp/token', { body: {} })
  const second = watched.post('/api/mcp/token', { body: {} })
  await settle()
  expect(verification.open()).toBe(true)
  state.proved = true
  verification.confirmed()
  expect(verification.open()).toBe(false)
  expect((await first).token).toBe('prt_synthetic_token')
  expect((await second).token).toBe('prt_synthetic_token')
  // Each was refused once and sent once more.
  expect(state.calls).toBe(4)
})

test('cancelling fails the change with the server\'s message, and other refusals do not ask', async () => {
  const { api } = server()
  const verification = createVerification()
  const watched = watchVerification(api, verification.ask)
  const pending = watched.post('/api/mcp/token', { body: {} }).then(() => null, (error: unknown) => error)
  await settle()
  expect(verification.open()).toBe(true)
  verification.cancelled()
  const error = await pending
  expect(needsVerification(error)).toBe(true)
  expect((error as ApiError).message).toBe('Confirm it\'s you to make this change.')

  const other = await watched.get('/api/admin/users').then(() => null, (failure: unknown) => failure)
  expect(other instanceof ApiError && other.status === 403).toBe(true)
  expect(needsVerification(other)).toBe(false)
  expect(verification.open()).toBe(false)
})
