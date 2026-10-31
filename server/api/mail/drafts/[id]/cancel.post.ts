import { z } from 'zod'
import { cancelSend } from '../../../../lib/mail-compose'
export default defineEventHandler(event =>
  cancelSend(validateInput(z.string().uuid(), getRouterParam(event, 'id'))),
)
