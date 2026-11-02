/** The settings menu: you, your settings, administration (admins only), and About at the very bottom. */
export const settingsGroups = [
  { value: 'user', label: 'User' },
  { value: 'settings', label: 'Settings' },
  { value: 'admin', label: 'Administration' },
] as const

export const settingsSections = [
  {
    value: 'profile',
    group: 'user',
    label: 'Profile',
    icon: 'i-lucide-circle-user-round',
    tone: 'emerald',
    description: 'Your name and email, how Postroom looks, and the data stored for you.',
  },
  {
    value: 'security',
    group: 'user',
    label: 'Security',
    icon: 'i-lucide-key-round',
    tone: 'amber',
    description: 'Your password, two-step sign-in and passkeys.',
  },
  {
    value: 'sessions',
    group: 'user',
    label: 'Sessions',
    icon: 'i-lucide-monitor-smartphone',
    tone: 'sky',
    description: 'Browsers signed in to your account.',
  },
  {
    value: 'accounts',
    group: 'settings',
    label: 'Accounts',
    icon: 'i-lucide-at-sign',
    tone: 'blue',
    description: 'Mail, calendars and contacts from your providers, and how Postroom handles them.',
  },
  {
    value: 'notifications',
    group: 'settings',
    label: 'Notifications',
    icon: 'i-lucide-bell',
    tone: 'blue',
    description: 'New Inbox mail, delivered to this browser.',
  },
  {
    value: 'privacy',
    group: 'settings',
    label: 'Privacy',
    icon: 'i-lucide-shield-check',
    tone: 'sky',
    description: 'External images and tracking content stay blocked until you allow a sender.',
  },
  {
    value: 'ai-provider',
    group: 'settings',
    label: 'AI provider',
    icon: 'i-lucide-cloud',
    tone: 'violet',
    description:
      'Connect Requesty, OpenRouter or another OpenAI-compatible API, and see every model request.',
  },
  {
    value: 'ai',
    group: 'settings',
    label: 'AI tagging',
    icon: 'i-lucide-sparkles',
    tone: 'amber',
    description: 'A model suggests tags, locally or through your AI provider. Manual choices always win.',
  },
  {
    value: 'search',
    group: 'settings',
    label: 'Semantic search',
    icon: 'i-lucide-brain-circuit',
    tone: 'blue',
    description: 'Embeddings let you search by meaning, not just keywords.',
  },
  {
    value: 'tags',
    group: 'settings',
    label: 'Tags & bundles',
    icon: 'i-lucide-tags',
    tone: 'rose',
    description: 'Labels mirrored to your mail server. Bundles appear as shortcuts above the message list.',
  },
  {
    value: 'system',
    group: 'admin',
    label: 'System',
    icon: 'i-lucide-hard-drive',
    tone: 'neutral',
    description: 'The database, background work, the server and how much each user stores.',
  },
  {
    value: 'users',
    group: 'admin',
    label: 'Users',
    icon: 'i-lucide-users',
    tone: 'rose',
    description: 'Users, invites and sign-up for this Postroom.',
  },
  {
    value: 'audit',
    group: 'admin',
    label: 'Audit log',
    icon: 'i-lucide-scroll-text',
    tone: 'neutral',
    description: 'Sign-ins, account changes and administrative actions.',
  },
  {
    value: 'about',
    group: 'about',
    label: 'About',
    icon: 'i-lucide-info',
    tone: 'emerald',
    description: 'What Postroom is, how it treats your data, and what it is built with.',
  },
] as const

export type SettingsSection = (typeof settingsSections)[number]

/** Links from before the menu was regrouped still land on the page that holds that content. */
const renamed: Record<string, SettingsSection['value']> = {
  account: 'profile',
  appearance: 'profile',
  mail: 'accounts',
  groupware: 'accounts',
  connections: 'accounts',
  general: 'system',
  admin: 'users',
}
/** The address of a settings page. */
export const settingsPath = (value: string) => `/settings/${settingsSection(value).value}`
export function settingsSection(value: unknown) {
  const name = typeof value === 'string' ? renamed[value] || value : value
  return settingsSections.find(section => section.value === name) || settingsSections[0]
}
