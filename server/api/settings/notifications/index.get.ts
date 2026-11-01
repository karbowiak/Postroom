import { pushSettings, subscriptionIdSchema } from '../../../lib/push-subscriptions'
export default defineEventHandler(async event => {
  const query = getQuery(event)
  const id = query.id ? validateInput(subscriptionIdSchema, { id: query.id }).id : undefined
  return await pushSettings(id)
})
