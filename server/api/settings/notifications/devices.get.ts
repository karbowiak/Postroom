import { notificationDevices } from '../../../lib/push-subscriptions'
export default defineEventHandler(
  async event => await notificationDevices(event.context.sessionHash as string | undefined),
)
