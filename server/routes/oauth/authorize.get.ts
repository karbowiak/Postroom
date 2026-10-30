import { validateAuthorization } from '../../lib/oauth'
export default defineEventHandler(event => {
  validateAuthorization(getQuery(event))
  return sendRedirect(
    event,
    `/oauth/consent?${new URLSearchParams(getQuery(event) as Record<string, string>)}`,
  )
})
