import { z } from 'zod'
import { validateAuthorization, issueCode, supportedScopes } from '../../lib/oauth'
import { requireSession } from '../../lib/auth'
export default defineEventHandler(async event => {
  const body = await readBody(event)
  const request = await validateAuthorization(body)
  const granted = validateInput(z.array(z.enum(supportedScopes)).min(1), body.grantedScopes)
  if (granted.some(scope => !request.scope.split(' ').includes(scope))) {
    throw createError({ statusCode: 400, message: 'Cannot grant permissions the client did not request.' })
  }
  return {
    redirect: await issueCode(
      { ...request, scope: [...new Set(granted)].sort().join(' ') },
      (await requireSession(event)).accountId,
    ),
  }
})
