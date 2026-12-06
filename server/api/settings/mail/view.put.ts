import { inboxViewSchema, saveInboxView } from '../../../lib/mail-inbox-view'

export default defineEventHandler(
  async event => await saveInboxView(validateInput(inboxViewSchema, await readBody(event))),
)
