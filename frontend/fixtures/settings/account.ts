// Settings fixture routes: the account (profile, sign-in, sessions).
import { FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import { fixtureQrSvg } from '../settings'
import type { FixtureStore } from '../store'
import { recoveryCodes } from './context'
import type { SettingsContext } from './context'

export function accountRoutes(store: FixtureStore, context: SettingsContext): Routes {
  const { s, audit } = context
  return {
    'GET /api/account': () => ({ ...s().profile, mailConnected: store.mail.accounts.length > 0 }),
    'PATCH /api/account': ({ body }) => {
      const name = body.name.trim()
      if (!name) throw new FixtureError(422, 'Enter your name.')
      if (name.length > 120) throw new FixtureError(422, 'Names have at most 120 characters.')
      s().profile.name = name
      const row = s().users.find(u => u.id === s().profile.id)
      if (row) row.name = name
      return { ok: true }
    },
    'PUT /api/account/email': ({ body }) => {
      const email = body.email.trim().toLowerCase()
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new FixtureError(422, 'Enter a valid email address.')
      if (body.password !== s().password) throw new FixtureError(403, 'That password is not correct.')
      if (s().users.some(u => u.id !== s().profile.id && u.email === email)) throw new FixtureError(409, 'Another user signs in with that email.')
      audit('account.email', '')
      s().profile.email = email
      const row = s().users.find(u => u.id === s().profile.id)
      if (row) row.email = email
      return { email }
    },
    'PUT /api/account/password': ({ body }) => {
      if (body.current !== s().password) throw new FixtureError(403, 'Your current password is not correct.')
      if (body.password.length < 10) throw new FixtureError(422, 'Use at least 10 characters.')
      s().password = body.password
      s().profile.passwordChangedAt = store.now
      return { ok: true }
    },
    'POST /api/account/totp/setup': () => {
      s().totpPending = 'JBSWY3DPEHPK3PXPFIXTURE'
      return { secret: s().totpPending!, uri: `otpauth://totp/Postroom:${s().profile.email}?secret=${s().totpPending}&issuer=Postroom`, qr: fixtureQrSvg(s().totpPending!) }
    },
    'POST /api/account/totp/enable': ({ body }) => {
      if (!s().totpPending) throw new FixtureError(409, 'Start the setup again.')
      if (!/^\d{6}$/.test(body.code.trim())) throw new FixtureError(422, 'Enter the 6-digit code from your app.')
      s().totpPending = null
      s().profile.totp = { enabled: true, enabledAt: store.now, recoveryCodesLeft: 10 }
      return { recoveryCodes: recoveryCodes() }
    },
    'POST /api/account/totp/disable': ({ body }) => {
      if (body.password !== s().password && !/^\d{6}$/.test(body.code ?? '')) throw new FixtureError(403, 'Confirm with your password or a code.')
      if (!s().profile.totp.enabled) throw new FixtureError(409, 'No authenticator is active.')
      s().profile.totp = { enabled: false, enabledAt: null, recoveryCodesLeft: 0 }
      return { ok: true }
    },
    'POST /api/account/recovery-codes': ({ body }) => {
      if (body.password !== s().password && !/^\d{6}$/.test(body.code ?? '')) throw new FixtureError(403, 'Confirm with your password or a code.')
      s().profile.totp.recoveryCodesLeft = 10
      return { recoveryCodes: recoveryCodes() }
    },
    'PATCH /api/account/passkeys/{id}': ({ params, body }) => {
      const key = s().profile.passkeys.find(p => p.id === params.id)
      if (!key) throw new FixtureError(404, 'Passkey not found')
      if (!body.name.trim()) throw new FixtureError(422, 'Give the passkey a name.')
      key.name = body.name.trim()
      return { ok: true }
    },
    'DELETE /api/account/passkeys/{id}': ({ params }) => {
      const before = s().profile.passkeys.length
      s().profile.passkeys = s().profile.passkeys.filter(p => p.id !== params.id)
      if (s().profile.passkeys.length === before) throw new FixtureError(404, 'Passkey not found')
      return { ok: true }
    },
    'GET /api/account/sessions': () => s().sessions,
    'DELETE /api/account/sessions/{id}': ({ params }) => {
      const found = s().sessions.find(x => x.id === params.id)
      if (!found) throw new FixtureError(404, 'Session not found')
      if (found.current) throw new FixtureError(409, 'Sign out to end this session.')
      s().sessions = s().sessions.filter(x => x.id !== params.id)
      return { ended: 1 }
    },
    'POST /api/account/sessions/others': () => {
      const ended = s().sessions.filter(x => !x.current).length
      s().sessions = s().sessions.filter(x => x.current)
      return { ended }
    },
  }
}
