// Settings fixture routes: the well-known providers (GET /api/accounts/presets) and their
// one-step setup (POST /api/accounts/presets). Setup creates a group via POST /api/accounts and
// attaches child accounts through the unified account routes.
import type { Schemas } from '../../api/client'
import { FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import type { FixtureStore } from '../store'
import type { SettingsContext } from './context'

type S = Schemas
type Server = { host: string; port: number; security: 'tls' | 'starttls' }

/** The catalogue and the servers behind it, as the backend's presets define them. */
const catalogue: (S['ConnectedAccountPreset'] & { imap: Server; smtp: Server; caldav?: string; carddav?: string })[] = [
  {
    provider: 'icloud', label: 'iCloud', services: ['mail', 'calendars', 'contacts'],
    appPasswords: 'https://account.apple.com/account/manage', note: 'Use your Apple Account email and an app-specific password.',
    imap: { host: 'imap.mail.me.com', port: 993, security: 'tls' }, smtp: { host: 'smtp.mail.me.com', port: 587, security: 'starttls' },
    caldav: 'https://caldav.icloud.com', carddav: 'https://contacts.icloud.com',
  },
  {
    provider: 'fastmail', label: 'Fastmail', services: ['mail', 'calendars', 'contacts'],
    appPasswords: 'https://app.fastmail.com/settings/security/apps', note: 'Use your Fastmail address and an app password.',
    imap: { host: 'imap.fastmail.com', port: 993, security: 'tls' }, smtp: { host: 'smtp.fastmail.com', port: 465, security: 'tls' },
    caldav: 'https://caldav.fastmail.com', carddav: 'https://carddav.fastmail.com',
  },
  {
    provider: 'gmail', label: 'Gmail', services: ['mail'],
    appPasswords: 'https://myaccount.google.com/apppasswords', note: 'Enable 2-Step Verification and create an app password.',
    imap: { host: 'imap.gmail.com', port: 993, security: 'tls' }, smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls' },
  },
  {
    provider: 'yahoo', label: 'Yahoo', services: ['mail'],
    appPasswords: 'https://login.yahoo.com/account/security', note: 'Create an app password for Postroom.',
    imap: { host: 'imap.mail.yahoo.com', port: 993, security: 'tls' }, smtp: { host: 'smtp.mail.yahoo.com', port: 465, security: 'tls' },
  },
]

export function presetRoutes(store: FixtureStore, context: SettingsContext, manual: Routes): Routes {
  const { allAccounts } = context
  const invalid = (message: string) => new FixtureError(400, message)
  const noQuery = {} as never
  return {
    'GET /api/accounts/presets': () => catalogue.map(({ provider, label, services, appPasswords, note }) => ({ provider, label, services, appPasswords, note })),
    'POST /api/accounts/presets': async ({ body }) => {
      const preset = catalogue.find(entry => entry.provider === body.provider)
      if (!preset) throw invalid('Choose a supported provider.')
      if (!body.services.length || body.services.length > 3) throw invalid('Choose one or more services for this preset.')
      if (new Set(body.services).size !== body.services.length) throw invalid('Choose each preset service once.')
      if (body.services.some(service => !preset.services.includes(service))) throw invalid('This preset does not support a selected service.')
      const label = (body.label ?? '').trim() || preset.label
      if (label.length > 100) throw invalid('Use a group name of up to 100 bytes.')
      const email = body.email.trim()
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw invalid('Enter a valid email address.')
      if (!body.password) throw invalid('Enter a valid app password for the selected services.')
      const mail = body.services.includes('mail')
      if (body.password === 'wrong') throw invalid(mail ? 'Could not verify the IMAP login and open Inbox over TLS.' : 'Could not verify the DAV login.')
      if (mail && allAccounts().some(a => a.type === 'mail' && a.email === email)) throw new FixtureError(409, 'That mail account is already connected.')

      const postAccount = manual['POST /api/accounts']! as (input: { params: Record<string, never>; query: never; body: S['AccountInput'] }) => Promise<S['AccountView']>
      const group = await postAccount({ params: {}, query: noQuery, body: { type: 'group', label } })
      group.provider = preset.provider
      if (mail) {
        await postAccount({
          params: {},
          query: noQuery,
          body: {
            type: 'mail', label, email, parentId: group.id, keywordMirroring: false,
            imap: { host: preset.imap.host, port: preset.imap.port, security: preset.imap.security, username: email, password: body.password },
            smtp: { host: preset.smtp.host, port: preset.smtp.port, security: preset.smtp.security, username: email, password: body.password },
          },
        })
      }
      for (const [selection, type, url, suffix] of [['calendars', 'caldav', preset.caldav, 'calendars'], ['contacts', 'carddav', preset.carddav, 'contacts']] as const) {
        if (!url || !body.services.includes(selection)) continue
        await postAccount({
          params: {},
          query: noQuery,
          body: { type, label: `${label} ${suffix}`, url, username: email, password: body.password, parentId: group.id },
        })
      }
      for (const child of group.children) child.provider = preset.provider
      return group
    },
  }
}
