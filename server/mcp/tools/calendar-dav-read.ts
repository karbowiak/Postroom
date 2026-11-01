import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { davReadSchema } from '../../lib/mcp-schemas'
import { advancedDavRead } from '../../lib/nextcloud-dav'
export default defineMcpTool({
  name: 'calendar_dav_read',
  title: 'Read advanced CalDAV data',
  description:
    'Advanced read-only DAV GET/OPTIONS/PROPFIND/REPORT against known objects/collections or discovered endpoints. Supports export, properties, filtering, sync, room/resource principal search and sharing metadata. FREEBUSY with endpoint=outbox accepts an ICS METHOD:REQUEST with exactly one VFREEBUSY for attendee availability; event/task invitations are forbidden in this read tool. Other bodies are XML. No DTD/entities, external URL, cookies or arbitrary headers. Depth 0/1. Prefer typed get tools for individual objects.',
  ...toolHints('calendar.read', false, true, false),
  inputSchema: davReadSchema,
  handler: async p => await scopedResult('calendar.read', async () => await advancedDavRead('calendar', p)),
})
