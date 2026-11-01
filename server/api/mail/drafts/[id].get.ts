import { z } from 'zod'
import { getDraft } from '../../../lib/mail-compose'
export default defineEventHandler(
  async event => await getDraft(validateInput(z.string().uuid(), getRouterParam(event, 'id'))),
)
