import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { davPutSchema } from '../../lib/mcp-schemas'
import { putDavObject } from '../../lib/mcp-dav'
export default defineMcpTool({
  name: 'calendar_object_put',
  title: 'Import or replace a full iCalendar object',
  description:
    'For creation, omitting collectionId uses your saved default calendar. ' +
    'Losslessly create/replace one VCALENDAR UID with VEVENT/VTODO/VJOURNAL, recurrence exceptions, VTIMEZONE, VALARM, attendees, attachments, categories and custom properties. For replacement provide id and current etag, preserving UID. The provider may send scheduling emails. Do not drop unknown properties when editing.',
  ...toolHints('calendar.write', true, false, true),
  inputSchema: davPutSchema,
  handler: async p => await scopedResult('calendar.write', async () => await putDavObject('calendar', p)),
})
