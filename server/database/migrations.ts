// Keep this manifest explicit: migrations are bundled into Nitro and also run
// directly in Bun. No runtime filesystem discovery or SQL asset copying needed.
import accounts from './migrations/accounts/0001-account-registry'
import core from './migrations/index/0001-core-cache'
import tags from './migrations/index/0002-tags-and-ai'
import live from './migrations/index/0003-live-updates'
import mailboxStatus from './migrations/index/0004-mailbox-status-index'
import rendering from './migrations/index/0005-mail-rendering'
import scopes from './migrations/accounts/0002-mcp-scopes'
import actions from './migrations/index/0006-mail-actions'
import draftAttachments from './migrations/index/0007-draft-attachments'
import draftSync from './migrations/index/0008-draft-sync'
import push from './migrations/accounts/0003-web-push'
import notifications from './migrations/index/0009-notifications'
import mailListIndex from './migrations/index/0010-mail-list-index'
import aiRequests from './migrations/index/0011-ai-requests'
import browserSessions from './migrations/accounts/0004-browser-sessions'
import serverIdentities from './migrations/accounts/0005-server-identities'
import loginCase from './migrations/accounts/0006-login-case'
export const accountMigrations = [
  accounts,
  scopes,
  push,
  browserSessions,
  serverIdentities,
  loginCase,
] as const
export const indexMigrations = [
  core,
  tags,
  live,
  mailboxStatus,
  rendering,
  actions,
  draftAttachments,
  draftSync,
  notifications,
  mailListIndex,
  aiRequests,
] as const
