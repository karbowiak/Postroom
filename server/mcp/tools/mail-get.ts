import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { db } from '../../lib/db'
import { getMail, searchMail } from '../../lib/search'
import { calendarEvents, listContacts } from '../../lib/dav'
import { status } from '../../lib/status'

const hints = {annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false}, _meta: {securitySchemes: [{type: 'oauth2', scopes: ['mail.read','calendar.read','contacts.read']}]}}
const result = (data: any) => ({content: [{type: 'text' as const, text: JSON.stringify(data)}], structuredContent: data})
export default defineMcpTool({name: 'mail_get', title: 'Read mail', ...hints, description: 'Read a locally indexed email by ID. Returns plain text, headers, folder, flags and attachment metadata. Follow nextOffset until null for long messages. Does not mark mail as read.',
    inputSchema: {id: z.number().int().positive(), offset: z.number().int().min(0).default(0), length: z.number().int().min(1).max(40_000).default(20_000)}, handler: ({id,offset,length}) => result(getMail(id,offset,length)),
  })
