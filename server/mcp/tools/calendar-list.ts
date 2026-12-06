import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { db } from '../../lib/db'
import { preferredCollectionId } from '../../lib/groupware-preferences'

const scope = 'calendar.read'

export default defineMcpTool({
  name: 'calendar_list',
  title: 'List calendars',
  ...toolHints(scope),
  description: 'List locally indexed CalDAV calendars and last sync times.',
  inputSchema: {},
  handler: () =>
    scopedResult(scope, async () => ({
      defaultCalendarId: await preferredCollectionId('calendar'),
      calendars: await db()
        .prepare(`SELECT id,name,synced_at FROM dav_collections WHERE kind='calendar' ORDER BY name`)
        .all(),
    })),
})
