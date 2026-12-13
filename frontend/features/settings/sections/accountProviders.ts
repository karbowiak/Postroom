// Providers an account can come from, ported from the reference (shared/connected-accounts.ts and
// shared/groupware.ts). The well-known providers (presets) come from GET /api/accounts/presets,
// which names them and their services and links their app-password help; the backend fills in
// their servers. This file keeps how each provider looks, and the manual choices.
import type { ImageAsset } from 'nsh/types'
import cloudCog from '../../../assets/icons/cloud-cog.svg'
import zap from '../../../assets/icons/zap.svg'
import type { Schemas } from '../../../api/client'
import type { SettingsTone } from '../../../data/settings'
import { si } from '../icons'

export type Preset = Schemas['ConnectedAccountPresetProvider']
export type ConnectedProvider = 'imap' | 'nextcloud' | 'caldav' | 'carddav' | Preset
export type GroupwareKind = 'nextcloud' | 'caldav' | 'carddav'

export interface ProviderLook {
  label: string
  icon: ImageAsset
  tone: SettingsTone
  provides: string
  note?: string
}

/**
 * How each provider looks. A preset's label and services shown in the chooser come from the
 * presets endpoint; the labels here name a saved account's provider when the list is not loaded.
 */
export const connectedProviders: Record<ConnectedProvider, ProviderLook> = {
  icloud: { label: 'iCloud', icon: si.cloud, tone: 'sky', provides: 'Mail' },
  fastmail: { label: 'Fastmail', icon: zap, tone: 'blue', provides: 'Mail' },
  gmail: { label: 'Gmail', icon: si.mail, tone: 'rose', provides: 'Mail' },
  yahoo: { label: 'Yahoo', icon: si.mail, tone: 'violet', provides: 'Mail' },
  nextcloud: { label: 'Nextcloud', icon: cloudCog, tone: 'sky', provides: 'Calendars and contacts', note: 'Create an app password in Nextcloud → Personal settings → Security.' },
  imap: { label: 'Other mail (IMAP)', icon: si['at-sign'], tone: 'emerald', provides: 'Mail from any IMAP server' },
  caldav: { label: 'Other calendar (CalDAV)', icon: si['calendar-days'], tone: 'emerald', provides: 'Calendars from any CalDAV server' },
  carddav: { label: 'Other contacts (CardDAV)', icon: si['contact-round'], tone: 'violet', provides: 'Contacts from any CardDAV server' },
}

/** The "Add account" choices after the presets the backend lists: any server. */
export const manualChoices: ConnectedProvider[] = ['nextcloud', 'imap', 'caldav', 'carddav']

/** Each service a preset can connect, as its checkbox names it. */
export const presetServiceLabels: Record<Schemas['ConnectedAccountPresetService'], string> = { mail: 'Mail', calendars: 'Calendars', contacts: 'Contacts' }

/** "Mail, calendars and contacts": what a preset's services cover, for the chooser. */
export function presetProvides(services: Schemas['ConnectedAccountPresetService'][]) {
  const names = services.map((service, index) => index ? presetServiceLabels[service].toLowerCase() : presetServiceLabels[service])
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? ''
}

export const groupwareKinds: Record<GroupwareKind, { label: string; urlHint: string }> = {
  nextcloud: { label: 'Nextcloud', urlHint: 'Your Nextcloud address, e.g. https://cloud.example.com' },
  caldav: { label: 'CalDAV', urlHint: 'The CalDAV server address, e.g. https://caldav.fastmail.com' },
  carddav: { label: 'CardDAV', urlHint: 'The CardDAV server address, e.g. https://carddav.fastmail.com' },
}

export const groupwareSyncIntervals = [
  { label: 'Every minute', value: 1 },
  { label: 'Every 5 minutes', value: 5 },
  { label: 'Every 15 minutes', value: 15 },
  { label: 'Every 30 minutes', value: 30 },
  { label: 'Every hour', value: 60 },
  { label: 'Every 6 hours', value: 360 },
  { label: 'Every day', value: 1440 },
  { label: 'Manual refresh only', value: 0 },
]

export const mailRoles = ['archive', 'trash', 'junk', 'sent', 'drafts'] as const
export const mailRoleLabels: Record<(typeof mailRoles)[number], string> = { drafts: 'Drafts', sent: 'Sent', junk: 'Junk', trash: 'Deleted', archive: 'Archive' }

/** "imap://host:143" or "host:993" as the contract's server, port and security. */
export function parseImapServer(value: string): { server: string; port: number; security: 'tls' | 'starttls' } | null {
  const text = value.trim()
  if (!text) return null
  const starttls = /^imap:\/\//i.test(text)
  const rest = text.replace(/^imaps?:\/\//i, '').replace(/\/.*$/, '')
  const match = rest.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/)
  if (!match) return null
  const port = match[2] ? Number(match[2]) : starttls ? 143 : 993
  if (!(port > 0 && port < 65536)) return null
  return { server: match[1]!.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, ''), port, security: starttls ? 'starttls' : 'tls' }
}
