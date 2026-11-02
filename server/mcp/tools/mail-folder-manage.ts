import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { manageMailFolder } from '../../lib/mcp-imap'
import { objectId } from '../../lib/mcp-schemas'
export default defineMcpTool({
  name: 'mail_folder_manage',
  title: 'Create or rename a mail folder',
  description:
    'Create an IMAP folder or rename an ordinary folder and its cached descendants. Use the exact hierarchy delimiter/path returned by mail_folders. Refuses overwriting destinations and renaming Inbox or configured special folders. Folder deletion/expunge is deliberately unavailable; use recoverable mail_move trash for messages. Inspect server state before retrying an uncertain rename.',
  ...toolHints('mail.write', true, false),
  inputSchema: {
    action: z.enum(['create', 'rename']),
    path: z.string().min(1).max(512),
    destination: z.string().min(1).max(512).optional(),
    accountId: objectId
      .optional()
      .describe('Mail account from mail_folders that owns the folder; defaults to the default account.'),
  },
  handler: async p =>
    await scopedResult(
      'mail.write',
      async () => await manageMailFolder(p.action, p.path, p.destination, undefined, p.accountId),
    ),
})
