import { tagActionSchema, changeTags } from '../../lib/tags'
export default defineEventHandler(async event =>
  changeTags(validateInput(tagActionSchema, await readBody(event))),
)
