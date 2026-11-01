import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolResult } from '../../lib/mcp-results'
import { tagActionSchema, changeTags } from '../../lib/tags'
import { processKeywords } from '../../lib/mail-keywords'
import { currentAccount } from '../../lib/accounts'
import { withAccount } from '../../lib/account-context'
export default defineMcpTool({
  name: 'mail_label_change',
  title: 'Apply or remove mail labels',
  description:
    'Apply/remove accepted labels or accept/reject AI suggestions. Accepted labels mirror to stable IMAP keywords through a persistent queue. Manual decisions override AI.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.write'] }] },
  inputSchema: tagActionSchema.shape,
  handler: async input => {
    const denied = mcpScopeDenied('mail.write')
    if (denied) return denied
    const result = await changeTags(input)
    void withAccount((await currentAccount())!.id, async () => await processKeywords()).catch(() => {})
    return toolResult(result)
  },
})
