import { defineNitroPlugin, useEvent } from 'nitropack/runtime'
import { setRequestAccountResolver } from '../lib/account-context'
import { authDb } from '../lib/accounts'
export default defineNitroPlugin(() => {
  authDb()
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
