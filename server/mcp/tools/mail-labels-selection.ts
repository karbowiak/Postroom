import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { mailAccountId, objectId } from '../../lib/mcp-schemas'
import { mailCollectionNames } from '../../../shared/mail-folders'
import { mailLabels } from '../../lib/mcp-mail'

const scope = 'mail.read'

export default defineMcpTool({
  name: 'mail_labels_selection',
  title: 'Inspect labels in the current mailbox',
  description:
    'Get labels, folder-scoped bundle counts, mixed-selection tag state and mirroring status. Specify folder or special collection to avoid counting messages globally; messageIds optionally describes a selection.',
  ...toolHints(scope, false, true, false),
  inputSchema: {
    folder: z.string().max(1000).optional(),
    collection: z.enum(mailCollectionNames).optional(),
    accountId: mailAccountId,
    messageIds: z.array(objectId).min(1).max(100).optional(),
  },
  handler: ({ accountId, ...p }) => scopedResult(scope, () => mailLabels({ ...p, mailAccountId: accountId })),
})
