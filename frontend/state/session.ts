// The sign-in session, the reference's auth-session data and its 401 middleware. At start it asks
// GET /api/auth/session; the app shows Sign in, the workspace, or a quiet splash while it asks.
//
// Every API call goes through `session.api`: a 401 from a route outside /api/auth (where a 401 means
// a wrong password or code) ends the session. Signing out, or a session that ends, drops the
// workspace (shell/Root.tsx), which takes the query cache and the live connection with it.
import { signal } from 'nsh'
import { ApiError } from '../api/client'
import type { Api, Schemas } from '../api/client'

export type SessionUser = Schemas['SessionUser']
export type SessionState = 'checking' | 'signedIn' | 'signedOut'

/** Why Sign in shows: a message above the form. */
export type SessionNotice = { tone: 'success' | 'warning' | 'error'; text: string }

export interface SessionOptions {
  api: Api
  /**
   * Forgets the session the device saved (native hosts): at sign-out, after a 401 or /live's 4401,
   * and when the server answers that no one is signed in.
   */
  forget?: () => void
}

/** Paths whose 401 is an answer about credentials, not an ended session. */
const credentialPath = (path: string) => path.startsWith('/api/auth/') && path !== '/api/auth/renew'

/** The API with a 401 hook: `onUnauthorized` runs for a 401 outside the sign-in routes. */
export function watchUnauthorized(api: Api, onUnauthorized: (path: string) => void): Api {
  type AnyCall = (path: string, ...rest: unknown[]) => Promise<unknown>
  const wrap = (call: unknown): any => async (path: string, ...rest: unknown[]) => {
    try {
      return await (call as AnyCall)(path, ...rest)
    } catch (error) {
      if (error instanceof ApiError && error.status === 401 && !credentialPath(path)) onUnauthorized(path)
      throw error
    }
  }
  return {
    get: wrap(api.get), post: wrap(api.post), put: wrap(api.put), patch: wrap(api.patch), delete: wrap(api.delete),
    withHeaders: { get: wrap(api.withHeaders.get) },
  }
}

/** A message for a failed sign-in request: the server's words, or what went wrong on the way. */
export function authErrorMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    if (error.status === 0) return error.message + '. Check your connection and the server address.'
    const message = (error.body as { message?: unknown } | null)?.message
    // The server takes writes only from its own address (POSTROOM_PUBLIC_URL): another name for it
    // (localhost for 127.0.0.1) reaches it but cannot sign in.
    if (error.status === 403 && message === 'Request origin is not allowed.') {
      return 'This server takes sign-ins only at its own address, its POSTROOM_PUBLIC_URL. Change the server to that address.'
    }
    if (typeof message === 'string' && message) return message
    if (error.status === 429) return 'Too many attempts. Try again later.'
    if (error.status >= 500) return 'The server had a problem. Try again in a moment.'
    return fallback
  }
  return (error as Error | null)?.message || fallback
}

export function createSession(options: SessionOptions) {
  const state = signal<SessionState>('checking')
  const user = signal<SessionUser | null>(null)
  const notice = signal<SessionNotice | null>(null)

  function end(message: SessionNotice | null) {
    if (state() === 'signedOut') return
    user.set(null)
    notice.set(message)
    state.set('signedOut')
    options.forget?.()
  }

  const api = watchUnauthorized(options.api, () => {
    if (state() === 'signedIn') end({ tone: 'warning', text: 'Your session ended. Sign in again to keep working.' })
  })

  /** Asks the server who is signed in. A server that cannot be reached shows Sign in with the reason. */
  async function check() {
    try {
      const session = await api.get('/api/auth/session')
      if (session?.user) {
        user.set(session.user)
        state.set('signedIn')
      } else {
        user.set(null)
        state.set('signedOut')
        // A saved session the server no longer knows (it expired while the app was closed).
        options.forget?.()
      }
    } catch (error) {
      // Not forgotten: an unreachable server says nothing about the session.
      user.set(null)
      notice.set({ tone: 'error', text: authErrorMessage(error, 'Could not check your session.') })
      state.set('signedOut')
    }
  }

  return {
    api, state, user, notice, check,
    /** After a sign-in step that set the cookie: loads the user and opens the workspace. */
    async signedIn() {
      notice.set(null)
      const session = await api.get('/api/auth/session')
      if (!session?.user) throw new Error('The server did not keep the sign-in. Check that cookies reach it.')
      user.set(session.user)
      state.set('signedIn')
    },
    /** POST /api/auth/logout, then Sign in. Throws when the server refused, and stays signed in. */
    async signOut() {
      await api.post('/api/auth/logout')
      end({ tone: 'success', text: 'You signed out.' })
    },
    /** The session ended without the user (a 401, or /live closing with 4401). */
    expired() {
      end({ tone: 'warning', text: 'Your session ended. Sign in again to keep working.' })
    },
  }
}

export type Session = ReturnType<typeof createSession>
