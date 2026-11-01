import { z } from 'zod'
import { draftSchema, saveDraft } from '../../../lib/mail-compose'
import { limitedJson } from '../../../lib/request-body'
export default defineEventHandler(async event => {
  const id = validateInput(z.string().uuid(), getRouterParam(event, 'id'))
  const input = validateInput(draftSchema, await limitedJson(event))
  if (input.id !== id) throw createError({ statusCode: 400, message: 'Draft ID mismatch.' })
  return await saveDraft(input)
})
