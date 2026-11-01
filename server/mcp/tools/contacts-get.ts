import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { readDavObject } from '../../lib/mcp-dav'
import { toolResult } from '../../lib/mcp-results'
const hints = {
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['contacts.read'] }] },
}
export default defineMcpTool({
  name: 'contacts_get',
  title: 'Read contact',
  ...hints,
  description:
    'Read a complete contact by local ID, including its current ETag, parsed fields with stable field IDs, groups, custom properties and lossless raw vCard. Use contacts_field_schema for structured field value order. No remote photo URL is fetched.',
  inputSchema: { id: z.number().int().positive() },
  handler: async ({ id }) => {
    const denied = mcpScopeDenied('contacts.read')
    if (denied) return denied
    return toolResult(await readDavObject('contacts', id))
  },
})
