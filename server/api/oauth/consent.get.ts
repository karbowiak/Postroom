import { validateAuthorization } from '../../lib/oauth'
export default defineEventHandler(event => {
  const request = validateAuthorization(getQuery(event))
  return {
    clientName: request.clientName,
    redirectUri: request.redirect_uri,
    scopes: request.scope.split(' '),
  }
})
