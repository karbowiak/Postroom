import { mcpScopeDenied } from '../../lib/mcp-scopes'
import { toolHints } from '../../lib/mcp-tools'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { status } from '../../lib/status'
import { toolResult as result } from '../../lib/mcp-results'
const hints = toolHints('mail.read')
export default defineMcpTool({
  name: 'mail_folders',
  title: 'List mail folders',
  ...hints,
  description:
    'List mail accounts (the first is the default for new mail) and their IMAP folders with indexed/remote counts, last successful sync and sync errors. Each folder names its mail_account_id; pass it as accountId to tools that take folder paths.',
  inputSchema: {},
  handler: async () => {
    const denied = mcpScopeDenied('mail.read')
    if (denied) return denied
    const mail = (await status()).mail
    return result({
      // Names and addresses only: the status summary carries no credentials.
      accounts: mail.accounts.map(({ id, label, email }, index) => ({
        id,
        label,
        email,
        default: index === 0,
      })),
      folders: mail.mailboxes,
    })
  },
})
