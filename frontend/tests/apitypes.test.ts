import { expect, test } from 'nsh/test'
import { adminUserId } from '../api/adminUsers'
import { ApiError, createApi, requestUrl } from '../api/client'
import { errorMessage, isStatus } from '../api/errors'
import { fixtureTransport } from '../fixtures/server/router'
import type { Routes } from '../fixtures/server/router'

test('types requests from the contract and routes them to fixture handlers', async () => {
  const routes: Routes = {
    'GET /api/tags': () => [{ id: 1, name: 'Work', color: 'blue', bundle: false, description: '' }],
    'PUT /api/tags/{id}': ({ params, body }) => ({ id: params.id, name: body.name, color: body.color, bundle: body.bundle ?? false, description: body.description ?? '' }),
  }
  const api = createApi(fixtureTransport(routes))
  const tags = await api.get('/api/tags')
  expect(tags[0]!.name).toBe('Work')
  const saved = await api.put('/api/tags/{id}', { params: { id: 7 }, body: { name: 'Home', color: 'rose', bundle: true, description: '' } })
  expect(saved.id).toBe(7)
  await expect(api.get('/api/status')).rejects.toMatchObject({ status: 501 })
})

test('keeps an admin user\'s string ID exact in the path', async () => {
  // Past 2^53 a JS number would round this ID; the adapter keeps the string.
  const id = '9007199254740993'
  expect(requestUrl({ path: '/api/admin/users/{id}', params: { id: adminUserId(id) }, query: {} })).toBe('/api/admin/users/9007199254740993')
  let seen: unknown
  const api = createApi(async request => { seen = request.params.id; return { status: 200, body: {} } })
  await api.delete('/api/admin/users/{id}', { params: { id: adminUserId(id) } })
  expect(seen).toBe(id)
  expect(() => adminUserId('12; drop')).toThrow()
})

test('reads failed requests for their message and status', () => {
  const conflict = new ApiError(409, { message: 'The tag order changed.' })
  expect(errorMessage(conflict, 'Fallback')).toBe('The tag order changed.')
  expect(errorMessage(new ApiError(500, null), 'Fallback')).toBe('Request failed with status 500')
  expect(errorMessage(null, 'Fallback')).toBe('Fallback')
  expect(errorMessage({ message: '' })).toBe('')
  expect(isStatus(conflict, 409)).toBe(true)
  expect(isStatus(conflict, 404)).toBe(false)
  expect(isStatus({ status: 409 }, 409)).toBe(false)
})
