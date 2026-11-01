import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { db } from '../../lib/db'
import { preferredCollectionId } from '../../lib/groupware-preferences'
const hints = {
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['calendar.read'] }] },
}
const result = (data: any) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  structuredContent: data,
})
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
