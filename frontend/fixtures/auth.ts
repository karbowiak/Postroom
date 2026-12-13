// Auth fixtures: the sign-in session of the fixture backend. One synthetic account (the Settings
// profile, alex@postroom.example, with the Settings fixture's password and two-step setting), a
// second-factor step, admin-issued reset and invite links, sign-out, the server's rule for new
// passwords, and the recent proof of identity that sensitive changes need. All values are made up.
//
// The auth state hangs off the store (a WeakMap), so the store's shape stays as it is. A store starts
// signed in, as the app has always started over fixtures; `setFixtureAuth(store, { signedIn: false })`
// starts it at Sign in. While signed out, every route outside /api/auth answers 401, as the backend does.
// The session starts with a fresh proof, as a sign-in leaves it; `setFixtureAuth(store, { verified:
// false })` makes it older than ten minutes, so a sensitive change answers 403 `verification-required`
// until POST /api/account/verify. The fixture clock stands still, so a proof never ages by itself.
import type { Schemas } from '../api/client'
import { FixtureError } from './server/router'
import type { Routes } from './server/router'
import type { FixtureStore } from './store'

/** The authenticator code the fixture accepts at the second step. */
export const fixtureTotpCode = '246810'
/** A recovery code the fixture accepts once. */
export const fixtureRecoveryCode = 'K7QF-M2XD'
/** Reset links an administrator "sent": one valid, one that also clears two-step sign-in. */
export const fixtureResetTokens = { valid: 'reset-alex-1d4e', clearsTwoStep: 'reset-alex-2f9a' } as const
/** An invite link for a new member. */
export const fixtureInviteToken = 'invite-jordan-7c21'
/** The setup code a new fixture server takes its first administrator with. */
export const fixtureSetupCode = 'FIXT-SETU-PC0D'
const letters = (code: string) => code.replace(/[^0-9a-z]/gi, '').toUpperCase()

const day = 86_400_000
/** Wrong passwords in a row before the fixture rate-limits sign-in, as the backend's limiter does. */
const attemptLimit = 5

/** Common passwords the fixture refuses in any letter case, standing in for the server's list. */
export const fixtureCommonPasswords = ['password1', 'iloveyou2', 'qwertyuiop', '1234567890qwertyuiop', 'correcthorsebatterystaple']

/** The fewest characters a new password needs: 8 with a passkey or two-step sign-in, else 15. */
export const passwordMinimum = (secondFactor: boolean) => secondFactor ? 8 : 15

/** The server's reason to refuse a new password, or null when it takes it. */
export function fixturePasswordProblem(password: string, secondFactor: boolean) {
  const length = [...password].length
  const minimum = passwordMinimum(secondFactor)
  if (length < minimum) return `Use a password with at least ${minimum} characters.`
  if (length > 1024) return 'Use a password with at most 1024 characters.'
  if (fixtureCommonPasswords.includes(password.toLowerCase())) return 'This password is on a list of common passwords. Choose another.'
  return null
}

/** Refuses a new password with a 400 that says why, as the server does. */
export function checkFixturePassword(password: string, secondFactor: boolean) {
  const problem = fixturePasswordProblem(password, secondFactor)
  if (problem) throw new FixtureError(400, problem)
}

/** Whether the fixture account has a second factor: an authenticator or a passkey. */
export const fixtureSecondFactor = (store: FixtureStore) =>
  store.settings.profile.totp.enabled || store.settings.profile.passkeys.length > 0

/** A sensitive change: refused until the session proves who the user is, as the server does. */
export function requireProof(store: FixtureStore) {
  if (!fixtureAuth(store).verified) {
    throw new FixtureError(403, 'Confirm it\'s you to make this change.', 'verification-required')
  }
}

export interface FixtureAuth {
  signedIn: boolean
  /** Whether the session proved who the user is within the last ten minutes. */
  verified: boolean
  /** Who is signed in when a registration replaced the seeded account. */
  user: { email: string; name: string; role: Schemas['Role'] } | null
  /** The open second-factor challenge, from a password that was correct. */
  challenge: string | null
  failures: number
  recoveryUsed: boolean
  options: Schemas['Options']
  resetsUsed: string[]
  inviteUsed: boolean
}

const states = new WeakMap<FixtureStore, FixtureAuth>()

/** The store's auth state, created signed in on first use. */
export function fixtureAuth(store: FixtureStore): FixtureAuth {
  let state = states.get(store)
  if (!state) {
    state = {
      signedIn: true, verified: true, user: null, challenge: null, failures: 0, recoveryUsed: false,
      options: { setup: false, signup: false }, resetsUsed: [], inviteUsed: false,
    }
    states.set(store, state)
  }
  return state
}

/**
 * Changes the store's auth state: `signedIn: false` starts at Sign in; `verified: false` ages the
 * session's proof of identity, so sensitive changes ask to confirm it is you; `twoStep` turns the
 * account's authenticator on or off; `signup` opens registration; `setup` makes the server new,
 * so the first registration (with `fixtureSetupCode`) creates its administrator.
 */
export function setFixtureAuth(store: FixtureStore, options: { signedIn?: boolean; verified?: boolean; twoStep?: boolean; signup?: boolean; setup?: boolean }) {
  const state = fixtureAuth(store)
  if (options.signedIn !== undefined) state.signedIn = options.signedIn
  if (options.verified !== undefined) state.verified = options.verified
  if (options.signup !== undefined) state.options = { ...state.options, signup: options.signup }
  if (options.setup !== undefined) state.options = { ...state.options, setup: options.setup }
  if (options.twoStep !== undefined) {
    store.settings.profile.totp = options.twoStep
      ? { enabled: true, enabledAt: store.now - 300 * day, recoveryCodesLeft: 8 }
      : { enabled: false, enabledAt: null, recoveryCodesLeft: 0 }
  }
  return state
}

/** Ends the session on the server side (expired, or signed out elsewhere): later requests get 401. */
export function endFixtureSession(store: FixtureStore) {
  fixtureAuth(store).signedIn = false
}

/**
 * Wraps every route outside /api/auth so it answers 401 while the store is signed out, as the
 * backend's session middleware does ("Sign in to continue.").
 */
export function requireSession(store: FixtureStore, routes: Routes): Routes {
  const guarded: Record<string, unknown> = {}
  for (const [key, handler] of Object.entries(routes)) {
    if (key.includes(' /api/auth/')) { guarded[key] = handler; continue }
    guarded[key] = (input: unknown) => {
      if (!fixtureAuth(store).signedIn) throw new FixtureError(401, 'Sign in to continue.')
      return (handler as (input: unknown) => unknown)(input)
    }
  }
  return guarded as Routes
}

export function authRoutes(store: FixtureStore): Routes {
  const auth = () => fixtureAuth(store)
  const profile = () => store.settings.profile
  const sessionUser = (): Schemas['SessionUser'] => {
    const who = auth().user
    return {
      accountId: who ? 'fixture-' + who.email : profile().id,
      email: who?.email ?? profile().email, name: who?.name ?? profile().name, role: who?.role ?? profile().role,
      mailConnected: who ? false : store.mail.accounts.length > 0, expires_at: store.now + 27 * day,
    }
  }
  const signIn = () => {
    const state = auth()
    state.signedIn = true
    // Signing in proves who the user is.
    state.verified = true
    state.challenge = null
    state.failures = 0
    return { email: sessionUser().email }
  }
  const resetStatus = (token: string): Schemas['ResetStatus'] => {
    const known = token === fixtureResetTokens.valid || token === fixtureResetTokens.clearsTwoStep
    if (!known || auth().resetsUsed.includes(token)) return { valid: false, email: null, clearsTwoStep: null, revokesApps: null, passwordMinLength: null }
    const clearsTwoStep = token === fixtureResetTokens.clearsTwoStep
    // The account keeps its passkeys, and its authenticator unless the link removes it.
    const keepsFactor = profile().passkeys.length > 0 || (profile().totp.enabled && !clearsTwoStep)
    return { valid: true, email: profile().email, clearsTwoStep, revokesApps: true, passwordMinLength: passwordMinimum(keepsFactor) }
  }
  const unavailable = () => {
    throw new FixtureError(503, 'Passkeys require a hostname in POSTROOM_PUBLIC_URL. Use localhost for local development.')
  }

  return {
    'GET /api/auth/session': () => ({ user: auth().signedIn ? sessionUser() : null }),
    'GET /api/auth/options': () => ({ ...auth().options }),
    'POST /api/auth/login': ({ body }) => {
      const state = auth()
      if (state.failures >= attemptLimit) throw new FixtureError(429, 'Too many attempts. Try again later.')
      const email = body.email.trim().toLowerCase()
      if (!email || !body.password) throw new FixtureError(422, 'Enter an email and password.')
      if (email !== profile().email || body.password !== store.settings.password) {
        state.failures++
        throw new FixtureError(401, 'Email or password is not correct.')
      }
      if (profile().totp.enabled) {
        state.challenge = 'challenge-' + Math.random().toString(36).slice(2, 10)
        return { secondFactor: state.challenge }
      }
      return signIn()
    },
    'POST /api/auth/second-factor': ({ body }) => {
      const state = auth()
      if (!state.challenge || body.challenge !== state.challenge) throw new FixtureError(401, 'This sign-in expired. Enter your password again.')
      const code = body.code.replace(/\s+/g, '')
      if (!code) throw new FixtureError(422, 'Enter an authenticator or recovery code.')
      if (code === fixtureTotpCode) return signIn()
      if (code.toUpperCase() === fixtureRecoveryCode && !state.recoveryUsed) {
        state.recoveryUsed = true
        profile().totp.recoveryCodesLeft = Math.max(0, profile().totp.recoveryCodesLeft - 1)
        return signIn()
      }
      throw new FixtureError(401, 'That code did not match. Try the current one.')
    },
    'POST /api/auth/logout': () => {
      const state = auth()
      state.signedIn = false
      state.user = null
      return { ok: true }
    },
    'POST /api/auth/renew': () => {
      if (!auth().signedIn) throw new FixtureError(401, 'Sign in to continue.')
      return { user: sessionUser() }
    },
    'GET /api/auth/reset': ({ query }) => resetStatus(String(query.token ?? '')),
    'POST /api/auth/reset': ({ body }) => {
      const status = resetStatus(body.token)
      if (!status.valid) throw new FixtureError(403, 'This reset link is no longer valid. Ask for a new one.')
      checkFixturePassword(body.password, status.passwordMinLength === passwordMinimum(true))
      store.settings.password = body.password
      if (status.clearsTwoStep) setFixtureAuth(store, { twoStep: false })
      auth().resetsUsed.push(body.token)
      // Every session of the account ends; the user signs in with the new password.
      auth().signedIn = false
      return { email: profile().email }
    },
    'GET /api/auth/invite': ({ query }) => {
      const valid = query.token === fixtureInviteToken && !auth().inviteUsed
      return valid ? { valid: true, email: 'jordan@postroom.example', role: 'user' } : { valid: false, email: null, role: null }
    },
    'POST /api/auth/register': ({ body }) => {
      const state = auth()
      const invited = body.invite === fixtureInviteToken && !state.inviteUsed
      if (body.invite && !invited) throw new FixtureError(403, 'This invite link is no longer valid.')
      if (!invited && !state.options.signup && !state.options.setup) throw new FixtureError(403, 'Sign-up is by invitation only.')
      // A new server's first account, its administrator, needs the setup code from its log.
      const setup = state.options.setup && !invited
      if (setup && letters(body.setupCode ?? '') !== letters(fixtureSetupCode)) {
        throw new FixtureError(403, 'Enter the setup code from the server\'s log. The server prints it when it starts without users.')
      }
      const email = (invited ? 'jordan@postroom.example' : body.email).trim().toLowerCase()
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new FixtureError(422, 'Enter a valid email address.')
      if (email === profile().email) throw new FixtureError(409, 'An account with that email already exists.')
      // A new account has no second factor yet.
      checkFixturePassword(body.password, false)
      if (invited) state.inviteUsed = true
      state.user = { email, name: body.name?.trim() || email.split('@')[0]!, role: setup ? 'admin' : 'user' }
      if (setup) state.options = { ...state.options, setup: false }
      state.signedIn = true
      return { email }
    },
    // A server without passkeys (no POSTROOM_PUBLIC_URL host) answers 503, as here.
    'POST /api/auth/passkey/options': unavailable,
    'POST /api/auth/passkey/verify': unavailable,
    // "Confirm it's you": the password, with a code while two-step sign-in is on.
    'POST /api/account/verify': ({ body }) => {
      if (body.password !== store.settings.password) throw new FixtureError(403, 'Your password is not correct.')
      if (profile().totp.enabled) {
        const code = (body.code ?? '').replace(/\s+/g, '')
        if (!code) throw new FixtureError(403, 'Enter the code from your authenticator app, or a recovery code.')
        const recovery = code.toUpperCase() === fixtureRecoveryCode && !auth().recoveryUsed
        if (code !== fixtureTotpCode && !recovery) throw new FixtureError(403, 'That code did not match. Try the current one.')
        if (recovery) {
          auth().recoveryUsed = true
          profile().totp.recoveryCodesLeft = Math.max(0, profile().totp.recoveryCodesLeft - 1)
        }
      }
      auth().verified = true
      return { verifiedUntil: store.now + 10 * 60_000 }
    },
    'POST /api/account/verify/passkey/options': unavailable,
    'POST /api/account/verify/passkey': unavailable,
  }
}
