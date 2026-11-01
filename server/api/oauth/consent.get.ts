import { validateAuthorization } from '../../lib/oauth'
export default defineEventHandler(async event => {
  const request = await validateAuthorization(getQuery(event))
  return {
    clientName: request.clientName,
    redirectUri: request.redirect_uri,
    scopes: request.scope.split(' '),
  }
})
