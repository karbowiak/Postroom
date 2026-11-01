import { z } from 'zod'
import { tagSchema, saveTag } from '../../lib/tags'
export default defineEventHandler(
  async event =>
    await saveTag(
      validateInput(tagSchema, await readBody(event)),
      validateInput(z.coerce.number().int().positive(), getRouterParam(event, 'id')),
    ),
)
