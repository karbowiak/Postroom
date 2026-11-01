import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId, pagination } from '../../lib/mcp-schemas'
import { searchDavObjects } from '../../lib/mcp-dav'
export default defineMcpTool({
  name: 'calendar_search',
  title: 'Search every calendar object',
  description:
    'Search indexed calendars across all dates, including events, tasks and journals. No time range required. Returns object IDs and ETags; use calendar_get for full data or calendar_events for expanded occurrences. Searches literal text; inspect index_status for freshness.',
  ...toolHints('calendar.read', false, true, false),
  inputSchema: { query: z.string().max(1000).default(''), calendarId: objectId.optional(), ...pagination },
  handler: async p =>
    await scopedResult(
      'calendar.read',
      async () => await searchDavObjects('calendar', p.query, p.calendarId, p.limit, p.offset),
    ),
})
