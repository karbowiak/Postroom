import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId, etag } from '../../lib/mcp-schemas'
import { changeContactGroup } from '../../lib/mcp-contacts'

const scope = 'contacts.write'

export default defineMcpTool({
  name: 'contacts_group_change',
  title: 'Add or remove contact group membership',
  description:
    'Apply or remove a CATEGORIES group on exact versioned contacts. Preserves every other vCard property and reports per-contact failures. This does not change Nextcloud user/group permissions.',
  ...toolHints(scope, false, true, false),
  inputSchema: {
    contacts: z
      .array(z.object({ id: objectId, etag }))
      .min(1)
      .max(100),
    group: z.string().trim().min(1).max(200),
    action: z.enum(['add', 'remove']),
  },
  handler: p => scopedResult(scope, () => changeContactGroup(p.contacts, p.group, p.action)),
})
