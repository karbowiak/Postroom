import { appearanceSchema, saveAppearance } from '../../lib/appearance'

export default defineEventHandler(async event => ({
  settings: saveAppearance(validateInput(appearanceSchema, await readBody(event))),
}))
