import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { davPutSchema } from '../../lib/mcp-schemas'
import { putDavObject } from '../../lib/mcp-dav'

export default defineMcpTool({
  name: 'calendar_object_put',
  title: 'Import or replace a full iCalendar object',
  description:
    'Losslessly create/replace one VCALENDAR UID with VEVENT/VTODO/VJOURNAL, recurrence exceptions, VTIMEZONE, VALARM, attendees, attachments, categories and custom properties. For create provide collectionId; for replacement provide id and current etag, preserving UID. Nextcloud may send scheduling emails. Do not drop unknown properties when editing.',
  ...toolHints('calendar.write', true, false, true),
  inputSchema: davPutSchema,
  handler: p => scopedResult('calendar.write', () => putDavObject('calendar', p)),
})
