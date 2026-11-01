import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { davReadSchema } from '../../lib/mcp-schemas'
import { advancedDavRead } from '../../lib/nextcloud-dav'
export default defineMcpTool({
  name: 'contacts_dav_read',
  title: 'Read advanced CardDAV data',
  description:
    'Advanced read-only DAV GET/OPTIONS/PROPFIND/REPORT against a known collection/object or your discovered home/principal endpoint. Supports export, property discovery, server-side filtering, sync reports, free/busy, sharing metadata and extension properties. body is XML; no DTD/entities, arbitrary URL, cookies or headers. Only depth 0/1. For a single item prefer the normal get tool.',
  ...toolHints('contacts.read', false, true, false),
  inputSchema: davReadSchema,
  handler: async p => await scopedResult('contacts.read', async () => await advancedDavRead('contacts', p)),
})
