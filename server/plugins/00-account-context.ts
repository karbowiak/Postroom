import { defineNitroPlugin, useEvent } from 'nitropack/runtime'
import { setRequestAccountResolver } from '../lib/account-context'
import { initializeAccounts } from '../lib/accounts'
import { initializePostgres } from '../lib/postgres'
export default defineNitroPlugin(async () => {
  await initializePostgres()
  await initializeAccounts()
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
