import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { db } from '../../lib/db'
import { getMail, searchMail } from '../../lib/search'
import { calendarEvents, listContacts } from '../../lib/dav'
import { status } from '../../lib/status'

const hints = {annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false}, _meta: {securitySchemes: [{type: 'oauth2', scopes: ['mail.read','calendar.read','contacts.read']}]}}
const result = (data: any) => ({content: [{type: 'text' as const, text: JSON.stringify(data)}], structuredContent: data})
export default defineMcpTool({name: 'calendar_events', title: 'Find calendar events', ...hints, description: 'Find calendar events overlapping an ISO UTC time range of at most 366 days. Expands recurring events and exceptions, preserves all-day dates and explicitly labels floating times. End is exclusive. Supports text filtering and pagination.',
    inputSchema: {start: z.iso.datetime(), end: z.iso.datetime(), query: z.string().max(1000).default(''), calendarId: z.number().int().positive().optional(), limit: z.number().int().min(1).max(200).default(100), offset: z.number().int().min(0).default(0)},
    handler: p => result(calendarEvents(p.start,p.end,p.query,p.calendarId,p.limit,p.offset)),
  })
