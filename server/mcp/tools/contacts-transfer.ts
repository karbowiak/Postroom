import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId, etag } from '../../lib/mcp-schemas'
import { transferDavObject } from '../../lib/nextcloud-dav'
export default defineMcpTool({
  name: 'contacts_transfer',
  title: 'Move or copy a contact',
  description:
    'Move/copy a versioned object to another existing calendar/address book of the same type. Refuses overwriting. Provider permissions/UID uniqueness apply; the result discloses synchronization. Destinations in another groupware account work too: the item is created there, confirmed on that server, then removed from the source (acrossAccounts in the result; a warning if the original could not be removed). A transfer is not atomic with local indexing: inspect state before retrying.',
  ...toolHints('contacts.write', true, false, true),
  inputSchema: { id: objectId, etag, destinationId: objectId, copy: z.boolean().default(false) },
  handler: async p =>
    await scopedResult(
      'contacts.write',
      async () => await transferDavObject('contacts', p.id, p.etag, p.destinationId, p.copy),
    ),
})
