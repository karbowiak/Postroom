import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { etag, objectId } from '../../lib/mcp-schemas'
import { restoreCalendarTrash } from '../../lib/nextcloud-dav'
import { groupwareConnection } from '../../lib/groupware-config'
export default defineMcpTool({
  name: 'calendar_trash_restore',
  enabled: async () => (await groupwareConnection())?.provider === 'nextcloud',
  title: 'Restore a deleted calendar item',
  description:
    "Restore an exact trashed calendar object to its original calendar using Nextcloud's restore endpoint and current ETag. item must be the numeric .ics filename returned by calendar_trash. Restoration can fail if retention expired or rights changed.",
  ...toolHints('calendar.write', false, false, true),
  inputSchema: {
    item: z.string().regex(/^\d+\.ics$/),
    etag,
    accountId: objectId.optional().describe('The Nextcloud account, when more than one is connected.'),
  },
  handler: async p =>
    await scopedResult('calendar.write', async () => await restoreCalendarTrash(p.item, p.etag, p.accountId)),
})
