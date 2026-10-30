import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { db } from '../../lib/db'
import { getMail, searchMail } from '../../lib/search'
import { calendarEvents, listContacts } from '../../lib/dav'
import { status } from '../../lib/status'

const hints = {annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false}, _meta: {securitySchemes: [{type: 'oauth2', scopes: ['mail.read','calendar.read','contacts.read']}]}}
const result = (data: any) => ({content: [{type: 'text' as const, text: JSON.stringify(data)}], structuredContent: data})
export default defineMcpTool({name: 'contacts_get', title: 'Read contact', ...hints, description: 'Read a full contact by its local numeric ID.', inputSchema: {id: z.number().int().positive()},
    handler: ({id}) => {
      const row = db().prepare(`SELECT o.id,o.data,c.name AS addressBook FROM dav_objects o JOIN dav_collections c ON c.id=o.collection_id WHERE c.kind='contacts' AND o.id=?`).get(id)
      if (!row) throw new Error('Contact not found')
      return result(row)
    },
  })
