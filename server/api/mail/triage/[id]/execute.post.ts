import { executeTriage, triageExecuteSchema, triageIdSchema } from '../../../../lib/mail-triage'

export default defineEventHandler(async event => {
  const id = validateInput(triageIdSchema, getRouterParam(event, 'id'))
  const { batch } = validateInput(triageExecuteSchema, await readBody(event))
  return await executeTriage(id, batch)
})
