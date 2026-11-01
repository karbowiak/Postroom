import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId, etag } from '../../lib/mcp-schemas'
import { transferDavObject } from '../../lib/nextcloud-dav'
export default defineMcpTool({
  name: 'calendar_transfer',
  title: 'Move or copy a calendar object',
  description:
    'Move/copy a versioned object to another existing calendar/address book of the same type. Refuses overwriting. Provider permissions/UID uniqueness apply; the result discloses synchronization. Destinations in another groupware account work too: the item is created there, confirmed on that server, then removed from the source (acrossAccounts in the result; a warning if the original could not be removed). A transfer is not atomic with local indexing: inspect state before retrying.',
  ...toolHints('calendar.write', true, false, true),
  inputSchema: { id: objectId, etag, destinationId: objectId, copy: z.boolean().default(false) },
  handler: async p =>
    await scopedResult(
      'calendar.write',
      async () => await transferDavObject('calendar', p.id, p.etag, p.destinationId, p.copy),
    ),
})
