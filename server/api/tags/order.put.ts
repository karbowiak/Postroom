import { reorderTags, tagOrderSchema } from '../../lib/tags'

export default defineEventHandler(
  async event => await reorderTags(validateInput(tagOrderSchema, await readBody(event))),
)
