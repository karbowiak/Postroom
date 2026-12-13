import { SignIn, SignInSplash } from '../features/auth/SignIn'
import { loadServerUrl, needsServerUrl } from '../features/auth/server'
import { syncAddress } from '../platform/address'
import { browserSocket, startSessionLive } from '../platform/live'
import type { CoreOptions } from '../state/core'
import { createSession } from '../state/session'
import { watchForUpdates } from '../state/updates'
import type { Session } from '../state/session'
import { createWorkspace, WorkspaceContext } from '../state/workspace'
import { ApiError } from '../api/client'
import '../ui/fonts'
import { Shell } from './Shell'

export interface RootProps extends CoreOptions {
  /** Ask for the server before signing in. Default: API mode on a native host (features/auth/server.ts). */
  askServer?: boolean
  /** Offer passkeys. Default: when the host has WebAuthn (the web). */
  passkeys?: boolean
}

/** One signed-in workspace. Signing out drops it, with its query cache and live connection. */
function SignedIn(props: { options: RootProps; session: Session }) {
  const { session, options } = props
  const workspace = createWorkspace({
    ...options,
    api: session.api,
    initialUser: session.user(),
    onSignOut: () => session.signOut(),
  })
  syncAddress(workspace)
  if (options.liveUrl) {
    startSessionLive(options.liveUrl, {
      invalidate: prefix => workspace.queries.invalidate(prefix),
      watched: () => {
        const box = workspace.mail.mailbox()
        return box.kind === 'folder' ? { folder: box.folder ?? 'INBOX', mailAccountId: box.mailAccountId ?? null } : { folder: '' }
      },
      checkSession: async () => {
        try {
          return Boolean((await session.api.get('/api/auth/session'))?.user)
        } catch (error) {
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return false
          throw error
        }
      },
      onUnauthorized: () => session.expired(),
      subscription: () => workspace.notifications.device(),
      onDesktopNotifications: id => void workspace.notifications.claim(id).catch(() => {}),
    }, options.openLive ?? browserSocket)
  }
  return <WorkspaceContext.Provider value={workspace}><Shell /></WorkspaceContext.Provider>
}

/**
 * The app root: the session decides between Sign in and the workspace (state/session.ts), with a
 * quiet splash while GET /api/auth/session answers. Both modes run it: fixture data starts signed
 * in unless the store says otherwise (fixtures/auth.ts).
 */
export function Root(props: RootProps) {
  const askServer = props.askServer ?? needsServerUrl(props.mode ?? 'fixtures')
  const session = createSession({ api: props.api })
  // A released app looks for its next release, signed in or not.
  if (props.mode === 'api') watchForUpdates()
  // A native host in API mode needs its saved server first; without one, Sign in asks for it.
  if (askServer) void loadServerUrl().then(url => url ? session.check() : session.state.set('signedOut'))
  else void session.check()
  // Reads `state()` only, so the workspace is built once per sign-in.
  return <>{session.state() === 'checking' ? <SignInSplash />
    : session.state() === 'signedIn' ? <SignedIn options={props} session={session} />
    : <SignIn session={session} askServer={askServer} passkeys={props.passkeys} />}</>
}
