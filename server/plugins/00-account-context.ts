import { defineNitroPlugin, useEvent } from 'nitropack/runtime'
import { setRequestAccountResolver } from '../lib/account-context'
import { initializeAccounts } from '../lib/accounts'
import { initializePostgres } from '../lib/postgres'
import { migrateLegacyGroupware } from '../lib/groupware-migration'
import { migrateLegacyMail } from '../lib/mail-migration'
import { attachConnectedAccounts } from '../lib/connected-accounts'
import { upgradeSecrets } from '../lib/secret-upgrade'
import { databaseFailed, databaseIsReady } from '../lib/database-ready'
export default defineNitroPlugin(async () => {
  try {
    await initializePostgres()
    await initializeAccounts()
    // Secrets first: the moves below seal new data with each user's own key.
    await upgradeSecrets()
    // Before any worker runs: the single stored groupware connection becomes a groupware account.
    await migrateLegacyGroupware()
    await migrateLegacyMail()
    await attachConnectedAccounts()
    databaseIsReady()
  } catch (error) {
    databaseFailed(error)
    throw error
  }
  setRequestAccountResolver(() => {
    try {
      const event = useEvent()
      return {
        accountId: event.context.accountId as string | undefined,
        mcpScopes: event.context.mcpScopes as string[] | undefined,
      }
    } catch {
      return undefined
    }
  })
})
