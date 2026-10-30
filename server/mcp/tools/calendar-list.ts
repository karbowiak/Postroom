import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { db } from '../../lib/db'
import { getMail, searchMail } from '../../lib/search'
import { calendarEvents, listContacts } from '../../lib/dav'
import { status } from '../../lib/status'

const hints = {annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false}, _meta: {securitySchemes: [{type: 'oauth2', scopes: ['mail.read','calendar.read','contacts.read']}]}}
const result = (data: any) => ({content: [{type: 'text' as const, text: JSON.stringify(data)}], structuredContent: data})
export default defineMcpTool({name: 'calendar_list', title: 'List calendars', ...hints, description: 'List locally indexed Nextcloud calendars and last sync times.', inputSchema: {},
    handler: () => result({calendars: db().prepare(`SELECT id,name,synced_at FROM dav_collections WHERE kind='calendar' ORDER BY name`).all()}),
  })
