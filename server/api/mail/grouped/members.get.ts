import { bundleMembersSchema, listBundleMembers } from '../../../lib/mail-grouped'

export default defineEventHandler(
  async event => await listBundleMembers(validateInput(bundleMembersSchema, getQuery(event))),
)
