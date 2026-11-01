import { z } from 'zod'
import { discardDraft } from '../../../lib/mail-compose'
export default defineEventHandler(
  async event => await discardDraft(validateInput(z.string().uuid(), getRouterParam(event, 'id'))),
)
