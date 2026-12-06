import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId } from '../../lib/mcp-schemas'
import { readDavObject } from '../../lib/mcp-dav'

const scope = 'calendar.read'

export default defineMcpTool({
  name: 'calendar_get',
  title: 'Read a calendar object',
  description:
    'Read a complete locally indexed calendar object by numeric object ID, including ETag, lossless ICS and parsed VEVENT/VTODO/VJOURNAL components, attendee states, recurrence, timezones, alarms and custom properties. Use this ETag for edits. Expanded occurrence IDs are not object IDs.',
  ...toolHints(scope, false, true, false),
  inputSchema: { id: objectId },
  handler: p => scopedResult(scope, () => readDavObject('calendar', p.id)),
})
