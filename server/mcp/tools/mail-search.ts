import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { searchMail } from '../../lib/search'
import { roleMailboxIds } from '../../lib/mail-collections'
import { mailCollectionNames } from '../../lib/mcp-mail'
import { mailAccountId } from '../../lib/mcp-schemas'
const hints = {
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['mail.read'] }] },
}
const result = (data: any) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  structuredContent: data,
})
export default defineMcpTool({
  name: 'mail_search',
  title: 'Search mail',
  ...hints,
  description:
    'Search locally indexed mail with exact word prefixes, semantic similarity, or hybrid ranking. Returns snippets and stable message IDs. Index coverage and semantic fallback are disclosed. For an email address use sender. Empty query lists recent mail.',
  inputSchema: {
    query: z.string().max(1000).optional(),
    mode: z.enum(['keyword', 'semantic', 'hybrid']).default('keyword'),
    folder: z.string().optional(),
    accountId: mailAccountId,
    collection: z
      .enum(mailCollectionNames)
      .optional()
      .describe(
        'Special mailbox collection; preserves filtering across all matching Sent/Trash/etc. folders.',
      ),
    sender: z.string().optional(),
    after: z.iso.datetime().optional(),
    before: z.iso.datetime().optional(),
    unread: z.boolean().optional(),
    flagged: z.boolean().optional(),
    hasAttachments: z.boolean().optional(),
    tagId: z.number().int().positive().optional(),
    serverKeyword: z.string().max(128).optional(),
    review: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).default(30),
    offset: z.number().int().min(0).default(0),
  },
  handler: async input => {
    const denied = mcpScopeDenied('mail.read')
    if (denied) return denied
    const { collection, accountId, ...query } = input
    if (collection && input.folder) throw new Error('Choose folder or collection, not both.')
    return result(
      await searchMail({
        ...query,
        mailAccountId: accountId,
        ...(collection ? { mailboxIds: await roleMailboxIds(collection, accountId) } : {}),
      }),
    )
  },
})
