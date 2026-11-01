import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId, etag } from '../../lib/mcp-schemas'
import { mcpEventPatchSchema, updateMcpEvent } from '../../lib/mcp-calendar'
export default defineMcpTool({
  name: 'calendar_update',
  title: 'Edit an event or one occurrence',
  description:
    'Patch an event using the ETag from calendar_get. Omitted fields are preserved. occurrence selects one recurrence instance using its original start; omit it to edit the entire series. The provider may notify attendees. Read again after conflicts; never retry against a newly fetched version without approval.',
  ...toolHints('calendar.write', true, true, true),
  inputSchema: { id: objectId, etag, patch: mcpEventPatchSchema, occurrence: z.string().max(40).optional() },
  handler: async p =>
    await scopedResult(
      'calendar.write',
      async () => await updateMcpEvent(p.id, p.etag, p.patch, p.occurrence),
    ),
})
