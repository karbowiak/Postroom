import { groupedMailSchema, listGroupedMail } from '../../lib/mail-grouped'

export default defineEventHandler(
  async event => await listGroupedMail(validateInput(groupedMailSchema, getQuery(event))),
)
