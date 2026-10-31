import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { contactCreateSchema, createContact } from '../../lib/contacts-write'
import { readDavObject } from '../../lib/mcp-dav'

export default defineMcpTool({
  name: 'contacts_create',
  title: 'Create a contact',
  description:
    'Create a Nextcloud contact with typed/labelled emails, phones, postal addresses, organization, birthdays, groups, custom fields and an optional inline photo. Use contacts_field_schema for supported field names and value order; unknown vCard properties can use contacts_object_put.',
  ...toolHints('contacts.write', false, false, false),
  inputSchema: contactCreateSchema.shape,
  handler: p =>
    scopedResult('contacts.write', () => createContact(p).then(card => readDavObject('contacts', card.id))),
})
