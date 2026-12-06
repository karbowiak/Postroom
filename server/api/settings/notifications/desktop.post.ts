import { z } from 'zod'
import { claimDesktopNotifications } from '../../../lib/notifications'
import { subscriptionIdSchema } from '../../../lib/push-subscriptions'
import { limitedJson } from '../../../lib/request-body'

const schema = subscriptionIdSchema.extend({ active: z.boolean() })

export default defineEventHandler(async event => {
  const { id, active } = validateInput(schema, await limitedJson(event, 1024))
  return await claimDesktopNotifications(id, event.context.sessionHash as string, active)
})
