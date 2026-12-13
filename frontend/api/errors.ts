// Reading failed requests: the message to show and the HTTP status. `ApiError` (api/client.ts)
// carries the server's message and status; other errors carry a message at most.
import { ApiError } from './client'

/** The message of a failed request (or any error with one), else `fallback`. */
export function errorMessage(error: unknown, fallback = '') {
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
    const message = (error as { message: string }).message
    if (message) return message
  }
  return fallback
}

/** Whether `error` is a failed request that answered `code` (409, 404…). */
export const isStatus = (error: unknown, code: number) => error instanceof ApiError && error.status === code

/**
 * Whether a sensitive change was refused until the user confirms who they are: 403 with the code
 * `verification-required` (state/verification.ts asks and sends it again).
 */
export const needsVerification = (error: unknown) =>
  isStatus(error, 403) && ((error as ApiError).body as { code?: unknown } | null)?.code === 'verification-required'
