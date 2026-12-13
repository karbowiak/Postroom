// Settings fixture routes: the account (profile, sign-in, sessions, the data export). Passkeys,
// two-step sign-in changes and starting an export need a recent proof of identity, as on the server
// (fixtures/auth.ts).
import type { Schemas } from '../../api/client'
import { checkFixturePassword, fixtureSecondFactor, passwordMinimum, requireProof } from '../auth'
import { clone, FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import { fixtureQrSvg } from '../settings'
import type { FixtureStore } from '../store'
import { day, recoveryCodes } from './context'
import type { SettingsContext } from './context'

/** Messages, calendar items and contacts in the synthetic export. */
const exportItems = 5210

const exportName = (at: number) => `postroom-export-${new Date(at).toISOString().slice(0, 10)}.zip`

/**
 * A synthetic data export in `state`, as GET /api/account/export shows it (`tests/FixtureApp.tsx`
 * seeds one). `large` is a ready export bigger than a native host saves.
 */
export function fixtureDataExport(store: FixtureStore, state: Schemas['ExportState'] | 'large'): Schemas['DataExport'] {
  const createdAt = store.now - (state === 'expired' ? 9 : 1) * day
  const finishedAt = createdAt + 4 * 60_000
  const base = {
    id: '5f3c1a9e2b7d4c6a8e0f1b2c3d4e5f60', createdAt, finishedAt, expiresAt: finishedAt + 7 * day,
    downloadedAt: null, fileName: exportName(finishedAt), progress: null, size: null, error: null,
  }
  switch (state) {
    case 'building':
      return { ...base, state, finishedAt: null, fileName: exportName(createdAt), progress: { phase: 'mail', done: 1840, total: exportItems } }
    case 'failed':
      return { ...base, state, error: 'The server ran out of disk space while it wrote the export.' }
    case 'expired':
      return { ...base, state }
    case 'large':
      return { ...base, state: 'ready', size: 412_000_000 }
    case 'ready':
      return { ...base, state, size: 3_412_000 }
  }
}

export function accountRoutes(store: FixtureStore, context: SettingsContext): Routes {
  const { s, audit } = context
  /** A password or code sent along with a two-step change must be right; an empty body relies on the proof. */
  const confirmation = (body: { password?: string | null; code?: string | null }) => {
    if (!body.password && !body.code) return
    if (body.password !== s().password && !/^\d{6}$/.test(body.code ?? '')) throw new FixtureError(403, 'Confirm with your password or a code.')
  }
  return {
    'GET /api/account': () => ({
      ...s().profile, mailConnected: store.mail.accounts.length > 0, passwordMinLength: passwordMinimum(fixtureSecondFactor(store)),
    }),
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
      checkFixturePassword(body.password, fixtureSecondFactor(store))
      s().password = body.password
      s().profile.passwordChangedAt = store.now
      return { ok: true }
    },
    'POST /api/account/totp/setup': () => {
      requireProof(store)
      s().totpPending = 'JBSWY3DPEHPK3PXPFIXTURE'
      return { secret: s().totpPending!, uri: `otpauth://totp/Postroom:${s().profile.email}?secret=${s().totpPending}&issuer=Postroom`, qr: fixtureQrSvg(s().totpPending!) }
    },
    'POST /api/account/totp/enable': ({ body }) => {
      requireProof(store)
      if (!s().totpPending) throw new FixtureError(409, 'Start the setup again.')
      if (!/^\d{6}$/.test(body.code.trim())) throw new FixtureError(422, 'Enter the 6-digit code from your app.')
      s().totpPending = null
      s().profile.totp = { enabled: true, enabledAt: store.now, recoveryCodesLeft: 10 }
      return { recoveryCodes: recoveryCodes() }
    },
    'POST /api/account/totp/disable': ({ body }) => {
      requireProof(store)
      confirmation(body)
      if (!s().profile.totp.enabled) throw new FixtureError(409, 'No authenticator is active.')
      s().profile.totp = { enabled: false, enabledAt: null, recoveryCodesLeft: 0 }
      return { ok: true }
    },
    'POST /api/account/recovery-codes': ({ body }) => {
      requireProof(store)
      confirmation(body)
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
      requireProof(store)
      const before = s().profile.passkeys.length
      s().profile.passkeys = s().profile.passkeys.filter(p => p.id !== params.id)
      if (s().profile.passkeys.length === before) throw new FixtureError(404, 'Passkey not found')
      return { ok: true }
    },
    // An export started here moves on with each read: half the items, the rest, then ready. A
    // seeded one (fixtureDataExport) stays as it is.
    'GET /api/account/export': () => {
      const current = s().dataExport
      const shown = clone(current)
      if (current?.state === 'building' && current.progress && current.id !== fixtureDataExport(store, 'building').id) {
        const done = Math.min(current.progress.total, current.progress.done + Math.ceil(current.progress.total / 2))
        if (current.progress.done >= current.progress.total) {
          s().dataExport = {
            ...current, state: 'ready', progress: null, size: 3_412_000, finishedAt: store.now,
            expiresAt: store.now + 7 * day, fileName: exportName(store.now),
          }
        } else {
          current.progress = { phase: done >= current.progress.total ? 'finishing' : 'mail', done, total: current.progress.total }
        }
      }
      return shown
    },
    'POST /api/account/export': () => {
      requireProof(store)
      if (s().dataExport?.state === 'building') throw new FixtureError(409, 'An export is already being built. Wait for it, or cancel it.')
      audit('account.export', '')
      s().dataExport = {
        id: (s().nextId++).toString(16).padStart(32, '0'), state: 'building', progress: { phase: 'mail', done: 0, total: exportItems },
        size: null, error: null, createdAt: store.now, finishedAt: null, expiresAt: store.now + 7 * day, downloadedAt: null,
        fileName: exportName(store.now),
      }
      return s().dataExport!
    },
    'DELETE /api/account/export/{id}': ({ params }) => {
      if (s().dataExport?.id !== params.id) throw new FixtureError(404, 'Export not found.')
      s().dataExport = null
      return { removed: true }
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
