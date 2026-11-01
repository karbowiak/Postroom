import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { status } from '../../lib/status'
const hints = {
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.read'] }] },
}
const result = (data: any) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  structuredContent: data,
})
export default defineMcpTool({
  name: 'mail_folders',
  title: 'List mail folders',
  ...hints,
  description: 'List IMAP folders, indexed/remote counts, last successful sync and sync errors.',
  inputSchema: {},
  handler: async () => {
    const denied = mcpScopeDenied('mail.read')
    if (denied) return denied
    return result({ folders: (await status()).mail.mailboxes })
  },
})
