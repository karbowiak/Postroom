import { pushSettings, subscriptionIdSchema } from '../../../lib/push-subscriptions'
export default defineEventHandler(event => {
  const query = getQuery(event)
  const id = query.id ? validateInput(subscriptionIdSchema, { id: query.id }).id : undefined
  return pushSettings(id)
})
