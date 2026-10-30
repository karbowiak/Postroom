import { tagSchema, saveTag } from '../../lib/tags'
export default defineEventHandler(async event => saveTag(validateInput(tagSchema, await readBody(event))))
