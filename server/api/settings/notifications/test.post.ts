import { subscriptionIdSchema } from '../../../lib/push-subscriptions'
import { testPush } from '../../../lib/notifications'
import { limitedJson } from '../../../lib/request-body'
import { rateLimit } from '../../../lib/auth'
export default defineEventHandler(async event => {
  rateLimit(event, 'push-test', 10, 60_000)
  return testPush(validateInput(subscriptionIdSchema, await limitedJson(event, 1024)).id)
})
