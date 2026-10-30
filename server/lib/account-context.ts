import { AsyncLocalStorage } from 'node:async_hooks'

const workers = new AsyncLocalStorage<string>()
let requestAccount: (() => { accountId?: string } | undefined) | undefined
export function setRequestAccountResolver(resolver: typeof requestAccount) {
  requestAccount = resolver
}
export function accountContext() {
  const worker = workers.getStore()
  if (worker) return { accountId: worker, inRequest: false }
  const request = requestAccount?.()
  return { accountId: request?.accountId, inRequest: !!request }
}
export function withAccount<T>(accountId: string, fn: () => T): T {
  return workers.run(accountId, fn)
}
