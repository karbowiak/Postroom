// Settings fixture routes: mail configuration (allowed senders, compose, reading), OpenPGP keys,
// reporters and tag mirroring.
import type { Routes } from '../server/router'
import { FixtureError } from '../server/router'
import type { FixtureStore } from '../store'
import { day } from './context'
import type { SettingsContext } from './context'

export function mailSettingsRoutes(store: FixtureStore, context: SettingsContext): Routes {
  const { s, allAccounts, mailAccount } = context
  const mailList = () => allAccounts().filter(a => a.type === 'mail')
  return {
    'GET /api/allowed-senders': () => ({ senders: s().senders }),
    'DELETE /api/allowed-senders': ({ body }) => {
      const before = s().senders.length
      s().senders = s().senders.filter(x => x.address !== body.address)
      return { removed: s().senders.length !== before }
    },
    'GET /api/configuration/mail/compose': () => s().compose,
    'PATCH /api/configuration/mail/compose': ({ body }) => {
      if (body.sendDelay != null && (body.sendDelay < 0 || body.sendDelay > 60)) throw new FixtureError(422, 'The send delay is between 0 and 60 seconds.')
      if (body.defaultAccount != null) mailAccount(body.defaultAccount)
      s().compose = {
        defaultAccount: 'defaultAccount' in body ? body.defaultAccount : s().compose.defaultAccount,
        sendDelay: body.sendDelay ?? s().compose.sendDelay,
        signature: body.signature ?? s().compose.signature,
      }
      return s().compose
    },
    'GET /api/configuration/mail/reading': () => s().reading,
    'PATCH /api/configuration/mail/reading': ({ body }) => {
      const delay = 'markReadDelay' in body ? body.markReadDelay : s().reading.markReadDelay
      if (delay != null && (!Number.isInteger(delay) || delay < 0 || delay > 300)) {
        throw new FixtureError(400, 'The delay is a whole number of seconds from 0 to 300.')
      }
      s().reading = { markReadDelay: delay ?? null }
      return s().reading
    },
    'GET /api/accounts/{id}/public-keys': ({ params }) => {
      mailAccount(params.id)
      return { keys: s().openpgp[params.id] ?? [] }
    },
    'POST /api/accounts/{id}/public-keys': ({ params, body }) => {
      mailAccount(params.id)
      if (!body.armor.includes('BEGIN PGP PUBLIC KEY BLOCK')) throw new FixtureError(422, 'Paste an ASCII-armored public key.')
      const fingerprint = Array.from({ length: 40 }, (_, i) => '0123456789ABCDEF'[(i * 7 + body.armor.length) % 16]).join('')
      const list = (s().openpgp[params.id] ??= [])
      list.push({ fingerprint, emails: [body.email.trim().toLowerCase()] })
      return { fingerprint }
    },
    'PUT /api/accounts/{id}/public-keys/{fingerprint}': ({ params, body }) => {
      const key = (s().openpgp[params.id] ?? []).find(k => k.fingerprint === params.fingerprint)
      if (!key) throw new FixtureError(404, 'Key not found')
      key.emails = body.emails
      return { ok: true }
    },
    'DELETE /api/accounts/{id}/public-keys/{fingerprint}': ({ params }) => {
      s().openpgp[params.id] = (s().openpgp[params.id] ?? []).filter(k => k.fingerprint !== params.fingerprint)
      return { ok: true }
    },
    'GET /api/accounts/{id}/reporter': ({ params }) => {
      mailAccount(params.id)
      return s().reporter[params.id] ?? { checkedAt: store.now, includeHistory: false, evidence: { domains: 0, messages: 0, supportingDomains: 0, supportingMessages: 0 }, reason: 'insufficient-reports' }
    },
    'PUT /api/accounts/{id}/reporter': ({ params, body }) => {
      mailAccount(params.id)
      const current = s().reporter[params.id] ?? { checkedAt: store.now, includeHistory: false, evidence: { domains: 0, messages: 0, supportingDomains: 0, supportingMessages: 0 } }
      if (body.action === 'pin') Object.assign(current, { pinnedId: body.id, activeId: body.id, pinExpiresAt: store.now + 90 * day, source: 'manual' })
      else if (body.action === 'reset') Object.assign(current, { pinnedId: null, pinExpiresAt: null, source: 'inbox-arrivals' })
      else current.includeHistory = body.enabled
      current.checkedAt = store.now
      s().reporter[params.id] = current
      return current
    },
    'GET /api/tags/mirroring': () => mailList().map(a =>
      s().mirroring[a.id] ?? { mailAccountId: a.id, enabled: false, pending: 0, failed: 0, uncertain: 0, latestProblem: null }),
    'PUT /api/tags/mirroring/{id}': ({ params, body }) => {
      mailAccount(params.id)
      const status = s().mirroring[params.id] ?? { mailAccountId: params.id, enabled: false, pending: 0, failed: 0, uncertain: 0, latestProblem: null }
      status.enabled = body.enabled
      s().mirroring[params.id] = status
      return status
    },
    'POST /api/tags/mirroring/retry': () => ({ queued: 0, checking: 0 }),
    'POST /api/tags/selection': ({ body }) => {
      const selected = store.mail.messages.filter(m => body.messageIds.includes(m.id))
      return {
        total: selected.length,
        providerLabels: [],
        tags: store.mail.tags.map(t => ({
          ...t,
          selected: selected.filter(m => m.tags.some(x => x.id === t.id && x.state === 'accepted')).length,
          suggested: selected.filter(m => m.tags.some(x => x.id === t.id && x.state === 'suggested')).length,
        })).filter(t => t.selected || t.suggested),
      }
    },
  }
}
