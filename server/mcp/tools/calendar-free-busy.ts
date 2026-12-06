import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId } from '../../lib/mcp-schemas'
import { calendarFreeBusy } from '../../lib/dav-operations'

const scope = 'calendar.read'

export default defineMcpTool({
  name: 'calendar_free_busy',
  title: 'Query server free/busy',
  description:
    'Ask the CalDAV provider for VFREEBUSY availability on a selected calendar and UTC time range up to 366 days. Requires server free/busy privileges; preserves availability and timezone decisions made by the server.',
  ...toolHints(scope, false, true, false),
  inputSchema: { calendarId: objectId, start: z.iso.datetime(), end: z.iso.datetime() },
  handler: p => scopedResult(scope, () => calendarFreeBusy(p.calendarId, p.start, p.end)),
})
