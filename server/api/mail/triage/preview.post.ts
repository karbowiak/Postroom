import { previewTriage, triagePreviewSchema } from '../../../lib/mail-triage'

export default defineEventHandler(
  async event => await previewTriage(validateInput(triagePreviewSchema, await readBody(event))),
)
