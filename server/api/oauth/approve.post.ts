import { defineEventHandler, getHeader, isError, readBody, setHeaders, setResponseStatus } from 'h3'
import { approveAuthorization, consentErrorPage, continuePage } from '../../lib/oauth-consent'
import { requireSession } from '../../lib/auth'

// The consent page posts JSON from JavaScript, or the plain form without it.
export default defineEventHandler(async event => {
  const form = getHeader(event, 'content-type')?.startsWith('application/x-www-form-urlencoded')
  const body = ((await readBody(event)) || {}) as Record<string, unknown>
  const { accountId } = await requireSession(event)
  if (!form) return { redirect: await approveAuthorization(body, accountId) }
  setHeaders(event, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  })
  try {
    return continuePage(await approveAuthorization(body, accountId))
  } catch (error) {
    // Only request errors carry a message meant for the user.
    if (!isError(error) || error.statusCode >= 500) throw error
    setResponseStatus(event, error.statusCode)
    return consentErrorPage(error.message, body)
  }
})
