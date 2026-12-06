import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { getMail } from '../../lib/search'

const scope = 'mail.read'

export default defineMcpTool({
  name: 'mail_get',
  title: 'Read mail',
  ...toolHints(scope, false, true, false, 'mail-reader'),
  description:
    'Read a locally indexed email by ID. Returns plain text, headers, folder, flags and attachment metadata. Follow nextOffset until null for long messages. Does not mark mail as read.',
  inputSchema: {
    id: z.number().int().positive(),
    offset: z.number().int().min(0).default(0),
    length: z.number().int().min(1).max(40000).default(20000),
  },
  handler: ({ id, offset, length }) => scopedResult(scope, () => getMail(id, offset, length)),
})
