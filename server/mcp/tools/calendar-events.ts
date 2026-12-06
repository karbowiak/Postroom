import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { calendarEvents } from '../../lib/dav'

const scope = 'calendar.read'

export default defineMcpTool({
  name: 'calendar_events',
  title: 'Find calendar events',
  ...toolHints(scope, false, true, false, 'agenda'),
  description:
    'Find calendar events overlapping an ISO UTC time range of at most 366 days. Expands recurring events and exceptions, preserves all-day dates and explicitly labels floating times. End is exclusive. Supports text filtering and pagination.',
  inputSchema: {
    start: z.iso.datetime(),
    end: z.iso.datetime(),
    query: z.string().max(1000).default(''),
    calendarId: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(200).default(100),
    offset: z.number().int().min(0).default(0),
  },
  handler: p =>
    scopedResult(scope, () => calendarEvents(p.start, p.end, p.query, p.calendarId, p.limit, p.offset)),
})
