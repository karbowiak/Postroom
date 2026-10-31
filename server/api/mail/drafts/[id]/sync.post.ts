import { z } from 'zod'
import { syncDraft } from '../../../../lib/mail-compose'
export default defineEventHandler(event =>
  syncDraft(validateInput(z.string().uuid(), getRouterParam(event, 'id'))),
)
