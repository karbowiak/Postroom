/**
 * Resolves once the database is migrated and stored data is upgraded at startup. Nitro does not wait
 * for asynchronous plugins, so background work and requests wait here instead of meeting a
 * half-upgraded schema.
 */
let markReady!: () => void
let markFailed!: (error: unknown) => void
export const databaseReady = new Promise<void>((resolve, reject) => {
  markReady = resolve
  markFailed = reject
})
// Callers that only wait must not turn a startup failure into an unhandled rejection of their own.
databaseReady.catch(() => {})
export const databaseIsReady = () => markReady()
export const databaseFailed = (error: unknown) => markFailed(error)
