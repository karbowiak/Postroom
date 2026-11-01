import { defineNitroPlugin, useEvent } from 'nitropack/runtime'
import { setRequestAccountResolver } from '../lib/account-context'
import { initializeAccounts } from '../lib/accounts'
import { initializePostgres } from '../lib/postgres'
import { migrateLegacyGroupware } from '../lib/groupware-migration'
export default defineNitroPlugin(async () => {
  await initializePostgres()
  await initializeAccounts()
  // Before any worker runs: the single stored groupware connection becomes a groupware account.
  await migrateLegacyGroupware()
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
