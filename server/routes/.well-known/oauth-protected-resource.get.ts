import { publicUrl } from '../../lib/config'
import { readScope, resourceUrl } from '../../lib/oauth'
export default defineEventHandler(() => ({
  resource: resourceUrl,
  authorization_servers: [publicUrl],
  scopes_supported: readScope.split(' '),
  bearer_methods_supported: ['header'],
}))
