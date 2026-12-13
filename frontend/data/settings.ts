// The settings menu, ported from the Nuxt reference (app/utils/settings-sections.ts), and pure
// helpers the settings sections share.

import { toneToken } from './tones'
import type { SettingsTone } from './tones'

export { toneToken }
export type { SettingsTone }

/** The settings menu, in the order people need it: you, your services, AI, administration (admins only), and About at the very bottom. */
export const settingsGroups = [
  { value: 'user', label: 'You' },
  { value: 'services', label: 'Mail, calendar & contacts' },
  { value: 'ai', label: 'AI & assistants' },
  { value: 'admin', label: 'Administration' },
] as const

export const settingsSections = [
  { value: 'profile', group: 'user', label: 'Profile', icon: 'circle-user-round', tone: 'emerald', description: 'Your name and sign-in email, and the data Postroom stores for you.' },
  { value: 'appearance', group: 'user', label: 'Appearance', icon: 'palette', tone: 'violet', description: 'Colors, type and density. Changes apply at once.' },
  { value: 'notifications', group: 'user', label: 'Notifications', icon: 'bell', tone: 'rose', description: 'New mail alerts on this device, and every other device that gets them.' },
  { value: 'security', group: 'user', label: 'Security', icon: 'key-round', tone: 'amber', description: 'Your password, two-step sign-in, passkeys and signed-in browsers.' },
  { value: 'accounts', group: 'services', label: 'Accounts', icon: 'at-sign', tone: 'blue', description: 'Mail, calendars and contacts from your providers.' },
  { value: 'mail', group: 'services', label: 'Mail', icon: 'mail', tone: 'sky', description: 'Reading, composing and external content.' },
  { value: 'calendar', group: 'services', label: 'Calendar & contacts', icon: 'calendar-days', tone: 'emerald', description: 'Where new events and contacts go, how often they sync, and event maps.' },
  { value: 'tags', group: 'services', label: 'Tags & bundles', icon: 'tags', tone: 'rose', description: 'Tags mirrored to your mail server, in priority order. Bundles group a day of mail in the card inbox.' },
  { value: 'ai', group: 'ai', label: 'AI', icon: 'sparkles', tone: 'amber', description: 'Your AI provider, then models for tagging, semantic search and Inbox highlights, and what requests cost.' },
  { value: 'mcp', group: 'ai', label: 'MCP access', icon: 'plug-zap', tone: 'emerald', description: 'Whether assistants can reach your data, and the token for local MCP clients.' },
  { value: 'users', group: 'admin', label: 'Users', icon: 'users', tone: 'rose', description: 'Users, invites and sign-up for this Postroom.' },
  { value: 'audit', group: 'admin', label: 'Audit log', icon: 'scroll-text', tone: 'neutral', description: 'Account changes and administrative actions.' },
  { value: 'system', group: 'admin', label: 'System', icon: 'hard-drive', tone: 'neutral', description: 'The database, background work, the server and how much each user stores.' },
  { value: 'about', group: 'about', label: 'About', icon: 'info', tone: 'emerald', description: 'What Postroom is, how it treats your data, and what it is built with.' },
] as const

export type SettingsSection = (typeof settingsSections)[number]
export type SettingsSectionValue = SettingsSection['value']

/** Addresses of the AI page's tabs (AISection). */
const renamed: Record<string, SettingsSectionValue> = { 'ai-usage': 'ai', 'ai-highlights': 'ai', search: 'ai' }

/** The section a path segment names, or the first section. */
export function settingsSection(value: unknown): SettingsSection {
  const name = typeof value === 'string' ? renamed[value] || value : value
  return settingsSections.find(section => section.value === name) || settingsSections[0]
}


