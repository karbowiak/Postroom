import type { ConnectionSecurity } from './connections'
import type { GroupwareAccountKind } from './groupware'

/**
 * Providers a connected account can come from. Presets fill in the servers so people only enter
 * their address and an app password; the generic kinds take any server.
 */
export type ConnectedProvider =
  'imap' | 'nextcloud' | 'caldav' | 'carddav' | 'icloud' | 'fastmail' | 'yahoo' | 'gmail'

type Server = { host: string; port: number; security: ConnectionSecurity }
export type ProviderPreset = {
  label: string
  icon: string
  tone: string
  /** What it can provide, in Settings language. */
  provides: string
  /** Prefilled servers; missing ones are asked for. */
  imap?: Server
  smtp?: Server
  caldav?: string
  carddav?: string
  /** Where to create an app password, when the provider needs one. */
  appPasswords?: string
  note?: string
}
export const connectedProviders: Record<ConnectedProvider, ProviderPreset> = {
  icloud: {
    label: 'iCloud',
    icon: 'i-lucide-cloud',
    tone: 'sky',
    provides: 'Mail, calendars and contacts',
    imap: { host: 'imap.mail.me.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.mail.me.com', port: 587, security: 'starttls' },
    caldav: 'https://caldav.icloud.com',
    carddav: 'https://contacts.icloud.com',
    appPasswords: 'https://account.apple.com/account/manage',
    note: 'Use your Apple Account email and an app-specific password.',
  },
  fastmail: {
    label: 'Fastmail',
    icon: 'i-lucide-zap',
    tone: 'blue',
    provides: 'Mail, calendars and contacts',
    imap: { host: 'imap.fastmail.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.fastmail.com', port: 465, security: 'tls' },
    caldav: 'https://caldav.fastmail.com',
    carddav: 'https://carddav.fastmail.com',
    appPasswords: 'https://app.fastmail.com/settings/security/apps',
    note: 'Use your Fastmail address and an app password.',
  },
  gmail: {
    label: 'Gmail',
    icon: 'i-lucide-mail',
    tone: 'rose',
    provides: 'Mail',
    imap: { host: 'imap.gmail.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls' },
    appPasswords: 'https://myaccount.google.com/apppasswords',
    note: 'Needs 2-Step Verification and an app password. Google calendars and contacts need Google sign-in, which is not available yet.',
  },
  yahoo: {
    label: 'Yahoo',
    icon: 'i-lucide-mail',
    tone: 'violet',
    provides: 'Mail',
    imap: { host: 'imap.mail.yahoo.com', port: 993, security: 'tls' },
    smtp: { host: 'smtp.mail.yahoo.com', port: 465, security: 'tls' },
    appPasswords: 'https://login.yahoo.com/myaccount/security/app-password',
    note: 'Use your Yahoo address and an app password.',
  },
  nextcloud: {
    label: 'Nextcloud',
    icon: 'i-lucide-cloud-cog',
    tone: 'sky',
    provides: 'Calendars and contacts',
    note: 'Create an app password in Nextcloud → Personal settings → Security.',
  },
  imap: {
    label: 'Other mail (IMAP)',
    icon: 'i-lucide-at-sign',
    tone: 'emerald',
    provides: 'Mail from any IMAP server',
  },
  caldav: {
    label: 'Other calendar (CalDAV)',
    icon: 'i-lucide-calendar-days',
    tone: 'emerald',
    provides: 'Calendars from any CalDAV server',
  },
  carddav: {
    label: 'Other contacts (CardDAV)',
    icon: 'i-lucide-contact-round',
    tone: 'violet',
    provides: 'Contacts from any CardDAV server',
  },
}
/** The order of the "Add account" choices: well-known providers first, then any server. */
export const providerChoices: ConnectedProvider[] = [
  'icloud',
  'fastmail',
  'gmail',
  'yahoo',
  'nextcloud',
  'imap',
  'caldav',
  'carddav',
]

export type MailServiceSummary = {
  id: number
  /** New mail is sent from the default mailbox unless another is chosen. */
  isDefault: boolean
  label: string
  email: string
  host: string
  port: number
  security: ConnectionSecurity
  user: string
  position: number
  folders: Record<string, string>
  smtp: {
    host: string
    port: number
    security: ConnectionSecurity
    user: string
    useMailCredentials: boolean
    hasPassword: boolean
  }
}
export type GroupwareServiceSummary = {
  id: number
  kind: GroupwareAccountKind
  label: string
  url: string
  user: string
  syncMinutes: number | null
  syncedAt: number | null
  error: string | null
  calendars: number
  addressBooks: number
}
export type ConnectedAccountView = {
  id: number
  provider: ConnectedProvider
  label: string
  mail: MailServiceSummary[]
  groupware: GroupwareServiceSummary[]
}
