import { validateAuthorization } from '../../lib/oauth'
export default defineEventHandler(async event => {
  await validateAuthorization(getQuery(event))
  return sendRedirect(
    event,
    `/oauth/consent?${new URLSearchParams(getQuery(event) as Record<string, string>)}`,
  )
})
