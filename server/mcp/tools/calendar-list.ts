import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolHints } from '../../lib/mcp-tools'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { db } from '../../lib/db'
import { preferredCollectionId } from '../../lib/groupware-preferences'
import { toolResult as result } from '../../lib/mcp-results'
const hints = toolHints('calendar.read')
export default defineMcpTool({
  name: 'calendar_list',
  title: 'List calendars',
  ...hints,
  description: 'List locally indexed CalDAV calendars and last sync times.',
  inputSchema: {},
  handler: async () => {
    const denied = mcpScopeDenied('calendar.read')
    if (denied) return denied
    return result({
      defaultCalendarId: await preferredCollectionId('calendar'),
      calendars: await db()
        .prepare(`SELECT id,name,synced_at FROM dav_collections WHERE kind='calendar' ORDER BY name`)
        .all(),
    })
  },
})
