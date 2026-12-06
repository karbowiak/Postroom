import { tagSchema, saveTag } from '../../lib/tags'
export default defineEventHandler(
  async event => await saveTag(validateInput(tagSchema, await readBody(event)), positiveIntegerParam(event)),
)
