import { readBody, type H3Event } from 'h3'
import { validateInput } from '../utils/validation'
import { rateLimit } from './auth'
import { queueAccountJob } from './background-jobs'
import { groupwareAccountSchema, saveGroupwareAccount } from './connections'
import { guardDav } from './dav-write'

export async function saveGroupwareAccountSettings(event: H3Event, target: 'create' | number) {
  await rateLimit(event, 'groupware-test', 10)
  const input = validateInput(groupwareAccountSchema, await readBody(event))
  const account = await guardDav(() => saveGroupwareAccount(input, target))
  await queueAccountJob('dav:sync')
  return { id: account.id }
}
