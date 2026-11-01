import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId, etag } from '../../lib/mcp-schemas'
import { contactPatchSchema } from '../../lib/contacts-write'
import { updateVersionedContact } from '../../lib/mcp-contacts'
export default defineMcpTool({
  name: 'contacts_update',
  title: 'Edit a contact',
  description:
    'Patch a contact using its current ETag. displayName and photo are independently optional. If fields is supplied it is the complete replacement list of editable fields: preserve field IDs and include fields to retain. Use contacts_get first. Omitted fields/photo and unknown raw properties remain unchanged.',
  ...toolHints('contacts.write', true, true, false),
  inputSchema: { id: objectId, etag, patch: contactPatchSchema },
  handler: async p =>
    await scopedResult('contacts.write', async () => await updateVersionedContact(p.id, p.etag, p.patch)),
})
