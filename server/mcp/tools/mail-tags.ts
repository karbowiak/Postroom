import { scopedResult, toolHints } from '../../lib/mcp-tools'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { listTags, serverKeywords } from '../../lib/tags'

const scope = 'mail.read'

export default defineMcpTool({
  name: 'mail_tags',
  title: 'List mail tags and bundles',
  description:
    'List local tags in bundle priority order, with IDs, integer priorities, descriptions, bundle settings and counts, plus raw IMAP keywords. Higher priority wins. Use tagId, serverKeyword or review with mail_search. Local annotations survive IMAP moves and reindexing when Message-ID and content match.',
  ...toolHints(scope, false, true, false),
  inputSchema: {},
  handler: () =>
    scopedResult(scope, async () => ({ tags: await listTags(), serverKeywords: await serverKeywords() })),
})
