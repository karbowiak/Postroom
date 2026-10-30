// Keep this manifest explicit: migrations are bundled into Nitro and also run
// directly in Bun. No runtime filesystem discovery or SQL asset copying needed.
import accounts from './migrations/accounts/0001-account-registry'
import core from './migrations/index/0001-core-cache'
import tags from './migrations/index/0002-tags-and-ai'
import live from './migrations/index/0003-live-updates'
import mailboxStatus from './migrations/index/0004-mailbox-status-index'
import rendering from './migrations/index/0005-mail-rendering'
export const accountMigrations = [accounts] as const
export const indexMigrations = [core, tags, live, mailboxStatus, rendering] as const
