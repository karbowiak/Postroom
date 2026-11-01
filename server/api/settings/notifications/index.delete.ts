import { removePushSubscription, subscriptionIdSchema } from '../../../lib/push-subscriptions'
import { limitedJson } from '../../../lib/request-body'
export default defineEventHandler(
  async event =>
    await removePushSubscription(validateInput(subscriptionIdSchema, await limitedJson(event, 1024)).id),
)
