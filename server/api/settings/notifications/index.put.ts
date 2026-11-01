import { pushSubscriptionSchema, savePushSubscription } from '../../../lib/push-subscriptions'
import { limitedJson } from '../../../lib/request-body'
export default defineEventHandler(
  async event =>
    await savePushSubscription(
      validateInput(pushSubscriptionSchema, await limitedJson(event, 8192)),
      event.context.sessionHash as string,
    ),
)
