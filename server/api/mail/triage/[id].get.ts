import { triageIdSchema, triageStatus } from '../../../lib/mail-triage'

export default defineEventHandler(
  async event => await triageStatus(validateInput(triageIdSchema, getRouterParam(event, 'id'))),
)
