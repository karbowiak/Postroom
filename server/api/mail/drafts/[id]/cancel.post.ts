import { z } from 'zod'
import { cancelSend } from '../../../../lib/mail-compose'
export default defineEventHandler(
  async event => await cancelSend(validateInput(z.string().uuid(), getRouterParam(event, 'id'))),
)
