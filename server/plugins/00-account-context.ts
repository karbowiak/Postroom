import { defineNitroPlugin, useEvent } from 'nitropack/runtime'
import { setRequestAccountResolver } from '../lib/account-context'
import { initializeAccounts } from '../lib/accounts'
import { initializePostgres } from '../lib/postgres'
import { upgradeSecrets } from '../lib/secret-upgrade'
import { databaseFailed, databaseIsReady } from '../lib/database-ready'
export default defineNitroPlugin(async () => {
  try {
    await initializePostgres()
    await initializeAccounts()
    await upgradeSecrets()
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
