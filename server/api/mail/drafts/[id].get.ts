import { z } from 'zod'
import { getDraft } from '../../../lib/mail-compose'
export default defineEventHandler(event =>
  getDraft(validateInput(z.string().uuid(), getRouterParam(event, 'id'))),
)
