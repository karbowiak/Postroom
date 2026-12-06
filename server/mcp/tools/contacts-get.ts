import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { readDavObject } from '../../lib/mcp-dav'

const scope = 'contacts.read'

export default defineMcpTool({
  name: 'contacts_get',
  title: 'Read contact',
  ...toolHints(scope, false, true, false),
  description:
    'Read a complete contact by local ID, including its current ETag, parsed fields with stable field IDs, groups, custom properties and lossless raw vCard. Use contacts_field_schema for structured field value order. No remote photo URL is fetched.',
  inputSchema: { id: z.number().int().positive() },
  handler: ({ id }) => scopedResult(scope, () => readDavObject('contacts', id)),
})
