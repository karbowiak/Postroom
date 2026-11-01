import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId, etag } from '../../lib/mcp-schemas'
import { deleteMcpEvent } from '../../lib/mcp-calendar'
export default defineMcpTool({
  name: 'calendar_delete',
  title: 'Delete an event or occurrence',
  description:
    'Delete an entire event/series, or cancel exactly one recurrence instance with occurrence. Requires the ETag from calendar_get. The provider may send cancellations; do not promise recoverability. Calendar trash/restore is available only in Nextcloud mode when supported.',
  ...toolHints('calendar.write', true, true, true),
  inputSchema: { id: objectId, etag, occurrence: z.string().max(40).optional() },
  handler: async p =>
    await scopedResult('calendar.write', async () => await deleteMcpEvent(p.id, p.etag, p.occurrence)),
})
