import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { defineEventHandler } from 'h3'
import * as dav from '../server/lib/dav'
import * as accounts from '../server/lib/groupware-accounts'
import * as jobs from '../server/lib/background-jobs'
import { positiveIntegerParam } from '../server/utils/validation'
import { requestEvent } from './helpers/http'

beforeAll(() => {
  vi.stubGlobal('defineEventHandler', defineEventHandler)
  vi.stubGlobal('positiveIntegerParam', positiveIntegerParam)
})
afterAll(() => vi.unstubAllGlobals())
afterEach(() => vi.restoreAllMocks())

function editRequest(id: string) {
  const request = new Request(`https://postroom.example.test/api/settings/groupware/accounts/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
  })
  const event = requestEvent(request)
  event.context.params = { id }
  Object.assign(event.node.req, {
    body: { kind: 'caldav', url: 'https://fixture.invalid', user: 'fixture', password: 'fixture' },
  })
  return event
}

it.each(['0', '-1', '1.5', 'not-an-id', '9007199254740992'])(
  'rejects groupware PUT with ID %s before provider verification, persistence or sync',
  async id => {
    const { default: edit } = await import('../server/api/settings/groupware/accounts/[id]/index.put')
    const stop = () => {
      throw new Error('Invalid groupware ID reached a provider or persistence')
    }
    const checks = [
      vi.spyOn(dav, 'davClient').mockImplementation(stop),
      vi.spyOn(accounts, 'createGroupwareAccount').mockImplementation(stop),
      vi.spyOn(accounts, 'updateGroupwareAccount').mockImplementation(stop),
      vi.spyOn(jobs, 'queueAccountJob').mockImplementation(stop),
    ]
    await expect(async () => edit(editRequest(id))).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid request parameters',
    })
    for (const check of checks) expect(check).not.toHaveBeenCalled()
  },
)

it('keeps an edit of a missing positive ID on the edit path', async () => {
  const { default: edit } = await import('../server/api/settings/groupware/accounts/[id]/index.put')
  const provider = vi.spyOn(dav, 'davClient').mockRejectedValue(new Error('Unexpected provider request'))
  await expect(edit(editRequest('7242'))).rejects.toMatchObject({
    statusCode: 404,
    message: 'Groupware account not found.',
  })
  expect(provider).not.toHaveBeenCalled()
})
