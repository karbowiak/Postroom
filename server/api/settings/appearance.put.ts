import { appearanceSchema, saveAppearance } from '../../lib/appearance'
export default defineEventHandler(async event => ({
  settings: await saveAppearance(validateInput(appearanceSchema, await readBody(event))),
}))
