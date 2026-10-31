import { pushSubscriptionSchema, savePushSubscription } from '../../../lib/push-subscriptions'
import { digest } from '../../../lib/accounts'
import { limitedJson } from '../../../lib/request-body'
export default defineEventHandler(async event =>
  savePushSubscription(
    validateInput(pushSubscriptionSchema, await limitedJson(event, 8192)),
    digest(getCookie(event, 'imapmcp_session')!),
  ),
)
