import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { listCalendarTrash } from '../../lib/nextcloud-dav'
import { objectId } from '../../lib/mcp-schemas'
import { groupwareConnection } from '../../lib/groupware-config'
export default defineMcpTool({
  name: 'calendar_trash',
  enabled: async () => (await groupwareConnection())?.provider === 'nextcloud',
  title: 'List deleted calendar items',
  description:
    'Read Nextcloud calendar trash metadata, filenames and ETags. Availability depends on server trash support/retention. Use calendar_dav_read with endpoint=trash and relativePath=objects/<filename> for the original ICS. This is distinct from mail Trash.',
  ...toolHints('calendar.read', false, true, false),
  inputSchema: {
    accountId: objectId.optional().describe('The Nextcloud account, when more than one is connected.'),
  },
  handler: async p => await scopedResult('calendar.read', async () => await listCalendarTrash(p.accountId)),
})
