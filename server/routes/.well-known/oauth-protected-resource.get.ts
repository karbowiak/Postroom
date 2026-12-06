import { publicUrl } from '../../lib/config'
import { supportedScopes, resourceUrl } from '../../lib/oauth'
export default defineEventHandler(() => ({
  resource: resourceUrl,
  resource_name: 'Postroom',
  authorization_servers: [publicUrl],
  scopes_supported: supportedScopes,
  bearer_methods_supported: ['header'],
}))
