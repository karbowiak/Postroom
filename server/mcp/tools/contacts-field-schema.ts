import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { contactFields } from '../../../shared/contact-fields'
export default defineMcpTool({
  name: 'contacts_field_schema',
  title: 'Discover supported contact fields',
  description:
    "Return contact field names, labels, accepted type hints and structured value component order. Use fields entries {name, value: string[], types: [], pref: false, label: ''}. Preserve id from contacts_get when editing existing fields.",
  ...toolHints('contacts.read', false, true, false),
  inputSchema: {},
  handler: async () =>
    await scopedResult('contacts.read', () => ({
      fields: contactFields,
      customProperties:
        'x-* properties are supported; full vCard 3.0/4.0 is supported by contacts_object_put.',
    })),
})
