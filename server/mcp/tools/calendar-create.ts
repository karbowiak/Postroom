import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { mcpEventCreateSchema, createMcpEvent } from '../../lib/mcp-calendar'
export default defineMcpTool({
  name: 'calendar_create',
  title: 'Create a calendar event',
  description:
    'Create an all-day or timed event with optional recurrence, attendees, organizer, reminders, categories, availability and privacy. Ends are exclusive; timed ISO values need an offset. The provider may send invitation emails. For custom properties, tasks, VTIMEZONE and DST-aware recurrence use calendar_object_put.',
  ...toolHints('calendar.write', false, false, true),
  inputSchema: mcpEventCreateSchema.shape,
  handler: async p => await scopedResult('calendar.write', async () => await createMcpEvent(p)),
})
