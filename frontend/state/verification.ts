// "Confirm it's you". The server refuses a sensitive change (passkeys, two-step sign-in, MCP access
// and tokens, an administrator's changes to users) with 403 `verification-required` when the
// session has not proved who the user is in the last ten minutes. The workspace's API asks the user
// (features/auth/VerifyDialog.tsx), and once they confirm, sends the same request once more. Requests
// that are refused while the dialog is open wait for the same answer. Cancelling rejects them with
// the server's message.
import { signal } from 'nsh'
import type { Api } from '../api/client'
import { needsVerification } from '../api/errors'

export function createVerification(options: { passkeys?: boolean } = {}) {
  const open = signal(false)
  let waiting: { answer: Promise<boolean>; settle: (confirmed: boolean) => void } | null = null

  /** Opens the dialog, or joins the one already open; resolves with whether the user confirmed. */
  function ask(): Promise<boolean> {
    if (!waiting) {
      let settle!: (confirmed: boolean) => void
      const answer = new Promise<boolean>(resolve => { settle = resolve })
      waiting = { answer, settle }
      open.set(true)
    }
    return waiting.answer
  }

  function finish(confirmed: boolean) {
    const current = waiting
    waiting = null
    open.set(false)
    current?.settle(confirmed)
  }

  return {
    /** Whether the dialog shows. */
    open,
    ask,
    /** Offer a passkey: true or false forces it, undefined follows the host's WebAuthn. */
    passkeys: options.passkeys,
    /** The server took the proof: the waiting requests go again. */
    confirmed: () => finish(true),
    /** The user closed the dialog: the waiting requests fail with the server's message. */
    cancelled: () => finish(false),
  }
}

export type Verification = ReturnType<typeof createVerification>

/** The API with the confirmation step: a request refused for want of a recent proof asks, then goes once more. */
export function watchVerification(api: Api, ask: () => Promise<boolean>): Api {
  type AnyCall = (path: string, ...rest: unknown[]) => Promise<unknown>
  const wrap = (call: unknown): any => async (path: string, ...rest: unknown[]) => {
    try {
      return await (call as AnyCall)(path, ...rest)
    } catch (error) {
      if (!needsVerification(error) || !(await ask())) throw error
      return (call as AnyCall)(path, ...rest)
    }
  }
  return {
    get: wrap(api.get), post: wrap(api.post), put: wrap(api.put), patch: wrap(api.patch), delete: wrap(api.delete),
    withHeaders: { get: wrap(api.withHeaders.get) },
  }
}
