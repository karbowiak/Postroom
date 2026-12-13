// Auth flow state, server options/token checks and step handlers for SignIn.
import { platform, setColorScheme, signal, UrlScheme } from 'nsh'
import type { Schemas } from '../../api/client'
import { loadDeviceColorMode, saveDeviceColorMode } from '../../state/appearance'
import { authErrorMessage } from '../../state/session'
import type { Session } from '../../state/session'
import { linkToken } from './links'
import { getAssertion, passkeysSupported } from './passkey'
import { passwordRule } from './password'
import { normalizeServerUrl, saveServerUrl, serverUrl } from './server'

export type AuthStep = 'server' | 'signin' | 'second-factor' | 'forgot' | 'reset' | 'register'

export function createSignInState(props: { session: Session; askServer?: boolean; passkeys?: boolean }) {
  const { session } = props
  const api = session.api
  const address = platform.os === 'web' ? UrlScheme.url() ?? '' : ''
  const inviteToken = signal(linkToken(address.includes('invite=') ? address : '', 'invite'))
  const resetToken = signal(linkToken(address.includes('reset=') ? address : '', 'reset'))

  const step = signal<AuthStep>(props.askServer && !serverUrl() ? 'server' : resetToken() ? 'reset' : inviteToken() ? 'register' : 'signin')
  const options = signal<Schemas['Options'] | null>(null)
  const invite = signal<Schemas['InviteStatus'] | null>(null)
  const reset = signal<Schemas['ResetStatus'] | null>(null)
  const server = signal(serverUrl())
  const name = signal('')
  const email = signal('')
  const password = signal('')
  const confirm = signal('')
  const code = signal('')
  /** The server's setup code, which the first account (the administrator) needs. */
  const setupCode = signal('')
  const resetLink = signal('')
  const challenge = signal('')
  const pending = signal(false)
  const error = signal('')
  const notice = signal(session.notice()?.text ?? '')
  const noticeTone = signal(session.notice()?.tone ?? 'success')
  const passkeys = props.passkeys ?? passkeysSupported()
  let touchedMode = false

  // The color mode saved on this device (Settings -> Appearance), before the workspace applies it.
  void loadDeviceColorMode().then(mode => {
    if (!touchedMode && (mode === 'light' || mode === 'dark')) setColorScheme(mode)
  })

  async function checkReset(token: string) {
    const status = await api.get('/api/auth/reset', { query: { token } })
    reset.set(status)
    resetToken.set(token)
    if (status.email) email.set(status.email)
  }

  async function loadServerInfo() {
    try { options.set(await api.get('/api/auth/options')) } catch { options.set(null) }
    if (inviteToken()) {
      try {
        const status = await api.get('/api/auth/invite', { query: { token: inviteToken() } })
        invite.set(status)
        if (status.email) email.set(status.email)
      } catch (failure) { error.set(authErrorMessage(failure, 'Could not check the invite.')) }
    }
    if (resetToken()) {
      try { await checkReset(resetToken()) } catch (failure) { error.set(authErrorMessage(failure, 'Could not check the reset link.')) }
    }
    if (options()?.setup && step() === 'signin') step.set('register')
  }
  if (step() !== 'server') void loadServerInfo()

  function show(next: AuthStep) {
    error.set('')
    notice.set('')
    step.set(next)
  }

  async function run(work: () => Promise<void>, fallback: string) {
    if (pending()) return
    pending.set(true)
    error.set('')
    try {
      await work()
    } catch (failure) {
      error.set(authErrorMessage(failure, fallback))
    } finally {
      pending.set(false)
    }
  }

  async function done() {
    password.set('')
    code.set('')
    confirm.set('')
    // A reset or invite link has done its job: leave its address.
    if (platform.os === 'web' && (resetToken() || inviteToken())) UrlScheme.setUrl('/', { history: 'replace' })
    await session.signedIn()
  }

  const signIn = () => run(async () => {
    if (!email().trim() || !password()) throw new Error('Enter your email and password.')
    const result = await api.post('/api/auth/login', { body: { email: email().trim(), password: password() } })
    if ('secondFactor' in result && result.secondFactor) {
      challenge.set(result.secondFactor)
      password.set('')
      show('second-factor')
      return
    }
    await done()
  }, 'Could not sign in. Please try again.')

  const verify = () => run(async () => {
    if (!code().trim()) throw new Error('Enter the code from your authenticator app, or a recovery code.')
    try {
      await api.post('/api/auth/second-factor', { body: { challenge: challenge(), code: code().trim() } })
    } catch (failure) {
      code.set('')
      throw failure
    }
    await done()
  }, 'That code did not work.')

  const openResetLink = () => run(async () => {
    const token = linkToken(resetLink(), 'reset')
    if (!token) throw new Error('Paste the reset link from your administrator.')
    await checkReset(token)
    if (!reset()?.valid) throw new Error('This reset link is no longer valid. Ask an administrator for a new one.')
    show('reset')
  }, 'Could not check the reset link.')

  const setPassword = () => run(async () => {
    if (password() !== confirm()) throw new Error('The passwords differ.')
    await api.post('/api/auth/reset', { body: { token: resetToken(), password: password() } })
    password.set('')
    confirm.set('')
    resetToken.set('')
    reset.set(null)
    if (platform.os === 'web') UrlScheme.setUrl('/', { history: 'replace' })
    step.set('signin')
    noticeTone.set('success')
    notice.set('Password set. Sign in with it now.')
  }, 'Could not set the password.')

  const register = () => run(async () => {
    await api.post('/api/auth/register', {
      body: {
        name: name().trim(), email: email().trim(), password: password(), invite: inviteToken() || undefined,
        setupCode: options()?.setup ? setupCode().trim() : undefined,
      },
    })
    await done()
  }, 'Could not create the account.')

  const passkeySignIn = () => run(async () => {
    const { challengeId, options: request } = await api.post('/api/auth/passkey/options')
    const response = await getAssertion(request)
    await api.post('/api/auth/passkey/verify', { body: { challengeId, response } })
    await done()
  }, 'Could not sign in with a passkey.')

  const chooseServer = () => run(async () => {
    const origin = normalizeServerUrl(server())
    if (!origin) throw new Error('Enter the address of your Postroom server, such as postroom.example.com.')
    // A Postroom server answers its sign-in options; a mail server's own site at the address does not.
    const previous = serverUrl()
    serverUrl.set(origin)
    try {
      await api.get('/api/auth/options')
    } catch {
      serverUrl.set(previous)
      throw new Error(`No Postroom server answers at ${origin.replace(/^https?:\/\//, '')}. Enter the address you open Postroom at in a browser, not your mail server's.`)
    }
    await saveServerUrl(origin)
    server.set(origin)
    show('signin')
    await loadServerInfo()
  }, 'Could not use that server.')

  const submit = () => ({
    server: chooseServer, signin: signIn, 'second-factor': verify, forgot: openResetLink, reset: setPassword, register,
  })[step()]()

  const heading = () => ({
    server: 'Connect to Postroom.',
    signin: 'Welcome back.',
    'second-factor': 'One more step.',
    forgot: 'Reset your password.',
    reset: 'Choose a new password.',
    register: options()?.setup ? 'Welcome to Postroom.' : 'Create your account.',
  })[step()]

  const subtitle = () => {
    const current = step()
    if (current === 'server') return 'Enter the address of your Postroom server.'
    if (current === 'second-factor') return 'Enter the code from your authenticator app, or a recovery code.'
    if (current === 'forgot') return 'An administrator can send you a reset link. Paste it here to choose a new password.'
    if (current === 'reset') {
      if (!reset()?.valid) return 'This reset link is no longer valid. Ask an administrator for a new one.'
      const status = reset()!
      return [
        'Every device signed in to this account is signed out.',
        status.revokesApps ? 'Connected apps and the MCP token are disconnected; set them up again after.' : '',
        status.clearsTwoStep ? 'Two-step sign-in is turned off, so you can set it up again with a new phone.' : '',
      ].filter(Boolean).join(' ')
    }
    if (current === 'register') {
      if (options()?.setup) return 'Create the first account. It administers this Postroom.'
      if (inviteToken() && invite() && !invite()!.valid) return 'This invite link is no longer valid. Ask for a new one.'
      return inviteToken() ? 'You were invited. Choose how you sign in.' : 'Sign-up is open on this Postroom.'
    }
    return 'Sign in to your Postroom.'
  }

  const submitLabel = () => ({
    server: 'Continue', signin: 'Sign in', 'second-factor': 'Verify', forgot: 'Continue', reset: 'Set password', register: 'Create account',
  })[step()]

  /** The rule for the password a new account or a reset link sets: 15 characters, or what the link says. */
  const passwordHint = () => passwordRule(step() === 'reset' ? reset()?.passwordMinLength : null)

  const canRegister = () => !!options()?.setup || !!options()?.signup || !!invite()?.valid
  const submitDisabled = () => (step() === 'register' && !canRegister()) || (step() === 'reset' && !reset()?.valid)

  function backToSignIn() {
    challenge.set('')
    code.set('')
    show('signin')
  }

  function toggleColorMode(next: 'light' | 'dark') {
    touchedMode = true
    setColorScheme(next)
    void saveDeviceColorMode(next)
  }

  return {
    step, options, invite, reset, server, name, email, password, confirm, code, setupCode, resetLink,
    pending, error, notice, noticeTone, passkeys,
    show, submit, passkeySignIn, backToSignIn, toggleColorMode,
    heading, subtitle, submitLabel, submitDisabled, passwordHint,
  }
}
