import { expect, test } from 'nsh/test'
import { ApiError, createApi } from '../api/client'
import { linkToken } from '../features/auth/links'
import { needsServerUrl, normalizeServerUrl } from '../features/auth/server'
import { createFixtureServer } from '../fixtures/server'
import { endFixtureSession, fixtureRecoveryCode, fixtureTotpCode, setFixtureAuth } from '../fixtures/auth'
import { createFixtureStore } from '../fixtures/store'
import { authErrorMessage, createSession, watchUnauthorized } from '../state/session'

test('normalizes the server a native user enters', () => {
  expect(normalizeServerUrl('mail.example.test')).toBe('https://mail.example.test')
  expect(normalizeServerUrl(' https://mail.example.com/login?x=1 ')).toBe('https://mail.example.com')
  expect(normalizeServerUrl('http://127.0.0.1:3010')).toBe('http://127.0.0.1:3010')
  expect(normalizeServerUrl('http://postroom.local')).toBe('http://postroom.local')
  // A server on this computer without a scheme is plain http, as `make serve` runs it.
  expect(normalizeServerUrl('localhost:3210')).toBe('http://localhost:3210')
  expect(normalizeServerUrl('127.0.0.1:3210')).toBe('http://127.0.0.1:3210')
  expect(normalizeServerUrl('https://localhost:3210')).toBe('https://localhost:3210')
  // Plain http only for development hosts; no credentials in the address.
  expect(normalizeServerUrl('http://mail.example.com')).toBe(null)
  expect(normalizeServerUrl('https://user:pw@mail.example.com')).toBe(null)
  expect(normalizeServerUrl('ftp://mail.example.com')).toBe(null)
  expect(normalizeServerUrl('')).toBe(null)
})

test('asks for the server only in API mode on a native host', () => {
  expect(needsServerUrl('api', 'macos')).toBe(true)
  expect(needsServerUrl('api', 'ios')).toBe(true)
  expect(needsServerUrl('api', 'web')).toBe(false)
  expect(needsServerUrl('fixtures', 'macos')).toBe(false)
})

test('reads reset and invite tokens from links or bare tokens', () => {
  expect(linkToken('https://postroom.example.test/login?reset=abc-123', 'reset')).toBe('abc-123')
  expect(linkToken('/login?next=/mail&invite=inv_9', 'invite')).toBe('inv_9')
  expect(linkToken('  abc-123 ', 'reset')).toBe('abc-123')
  expect(linkToken('https://postroom.example.test/login', 'reset')).toBe('')
})

test('a 401 outside the sign-in routes ends the session; a wrong password does not', async () => {
  const store = createFixtureStore()
  setFixtureAuth(store, { signedIn: false, twoStep: false })
  const ended: string[] = []
  const api = watchUnauthorized(createApi(createFixtureServer({ store }).transport), path => ended.push(path))
  expect((await api.get('/api/auth/session')).user ?? null).toBe(null)
  await api.post('/api/auth/login', { body: { email: 'alex@postroom.example', password: 'wrong password' } }).catch(() => undefined)
  expect(ended).toEqual([])
  await api.get('/api/status').catch(() => undefined)
  expect(ended).toEqual(['/api/status'])
  await api.post('/api/auth/login', { body: { email: 'alex@postroom.example', password: 'correct horse battery staple' } })
  expect((await api.get('/api/status')).account.email).toBe('alex@postroom.example')
  endFixtureSession(store)
  const error = await api.get('/api/status').catch(failure => failure)
  expect((error as ApiError).status).toBe(401)
})

test('the saved session is forgotten when the session ends, not while the server cannot be reached', async () => {
  const store = createFixtureStore()
  let forgotten = 0
  const forget = () => { forgotten++ }
  const session = createSession({ api: createApi(createFixtureServer({ store }).transport), forget })

  // Signed in: nothing to forget.
  await session.check()
  expect(session.state()).toBe('signedIn')
  expect(forgotten).toBe(0)
  // A 401 outside the sign-in routes, then /live's 4401 once signed in again, then a sign-out.
  endFixtureSession(store)
  await session.api.get('/api/status').catch(() => undefined)
  expect([session.state(), forgotten]).toEqual(['signedOut', 1])
  setFixtureAuth(store, { signedIn: true })
  await session.check()
  session.expired()
  expect([session.state(), forgotten]).toEqual(['signedOut', 2])
  await session.check()
  await session.signOut()
  expect([session.state(), forgotten]).toEqual(['signedOut', 3])
  // A launch whose saved session the server no longer knows.
  await session.check()
  expect(forgotten).toBe(4)

  // A server that cannot be reached says nothing about the session.
  const offline = createSession({ api: createApi(async () => { throw new ApiError(0, { message: 'Could not reach the server' }) }), forget })
  await offline.check()
  expect(offline.state()).toBe('signedOut')
  expect(forgotten).toBe(4)
})

test('the fixture second step takes the authenticator code once the password is right', async () => {
  const store = createFixtureStore()
  setFixtureAuth(store, { signedIn: false, twoStep: true })
  const api = createApi(createFixtureServer({ store }).transport)
  const result = await api.post('/api/auth/login', { body: { email: 'alex@postroom.example', password: 'correct horse battery staple' } })
  const challenge = (result as { secondFactor: string }).secondFactor
  expect(typeof challenge).toBe('string')
  await api.post('/api/auth/second-factor', { body: { challenge, code: fixtureTotpCode } })
  expect((await api.get('/api/auth/session')).user?.email).toBe('alex@postroom.example')
  await api.post('/api/auth/logout')
  expect((await api.get('/api/auth/session')).user ?? null).toBe(null)
  // A recovery code works once.
  const again = async () => (await api.post('/api/auth/login', { body: { email: 'alex@postroom.example', password: 'correct horse battery staple' } }) as { secondFactor: string }).secondFactor
  await api.post('/api/auth/second-factor', { body: { challenge: await again(), code: fixtureRecoveryCode.toLowerCase() } })
  await api.post('/api/auth/logout')
  const reused = await api.post('/api/auth/second-factor', { body: { challenge: await again(), code: fixtureRecoveryCode } }).catch(failure => failure)
  expect((reused as ApiError).status).toBe(401)
})

test('sign-in errors read as the server says, or say what went wrong', () => {
  expect(authErrorMessage(new ApiError(0, { message: 'Could not reach the server' }), 'x')).toBe('Could not reach the server. Check your connection and the server address.')
  expect(authErrorMessage(new ApiError(401, { message: 'Email or password is not correct.' }), 'x')).toBe('Email or password is not correct.')
  expect(authErrorMessage(new ApiError(403, { message: 'Request origin is not allowed.' }), 'x'))
    .toBe('This server takes sign-ins only at its own address, its POSTROOM_PUBLIC_URL. Change the server to that address.')
  expect(authErrorMessage(new ApiError(429, ''), 'x')).toBe('Too many attempts. Try again later.')
  expect(authErrorMessage(new ApiError(502, ''), 'x')).toBe('The server had a problem. Try again in a moment.')
})
