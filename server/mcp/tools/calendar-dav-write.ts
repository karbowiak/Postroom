import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { davWriteSchema } from '../../lib/mcp-schemas'
import { advancedDavWrite } from '../../lib/nextcloud-dav'
export default defineMcpTool({
  name: 'calendar_dav_write',
  title: 'Manage advanced calendar DAV features',
  description:
    'Sharing, publishing and ACL changes require Nextcloud mode. ' +
    'Advanced DAV collection management: create calendars/address books with MKCALENDAR/MKCOL as a named home child; rename/recolor/description/timezone/availability using PROPPATCH; share/unshare/publish with explicit XML POST; conditional object or confirmed collection deletion. Can expose data to other users/public or trigger notifications; obtain approval for exact recipients/body. Inspect capability and multistatus responses. A collection delete affects every contained object. No arbitrary external URL or headers.',
  ...toolHints('calendar.write', true, false, true),
  inputSchema: davWriteSchema,
  handler: async p => await scopedResult('calendar.write', async () => await advancedDavWrite('calendar', p)),
})
