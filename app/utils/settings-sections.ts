/** The settings menu, in the order people need it: you, your services, AI, administration (admins only), and About at the very bottom. */
export const settingsGroups = [
  { value: 'user', label: 'You' },
  { value: 'services', label: 'Mail, calendar & contacts' },
  { value: 'ai', label: 'AI & assistants' },
  { value: 'admin', label: 'Administration' },
] as const

export const settingsSections = [
  {
    value: 'profile',
    group: 'user',
    label: 'Profile',
    icon: 'i-lucide-circle-user-round',
    tone: 'emerald',
    description: 'Your name and sign-in email, and the data Postroom stores for you.',
  },
  {
    value: 'appearance',
    group: 'user',
    label: 'Appearance',
    icon: 'i-lucide-palette',
    tone: 'violet',
    description: 'Colours, type and density. Changes apply at once.',
  },
  {
    value: 'notifications',
    group: 'user',
    label: 'Notifications',
    icon: 'i-lucide-bell',
    tone: 'rose',
    description: 'New mail alerts on this device, and every other device that gets them.',
  },
  {
    value: 'security',
    group: 'user',
    label: 'Security',
    icon: 'i-lucide-key-round',
    tone: 'amber',
    description: 'Your password, two-step sign-in, passkeys and signed-in browsers.',
  },
  {
    value: 'accounts',
    group: 'services',
    label: 'Accounts',
    icon: 'i-lucide-at-sign',
    tone: 'blue',
    description: 'Mail, calendars and contacts from your providers.',
  },
  {
    value: 'mail',
    group: 'services',
    label: 'Mail',
    icon: 'i-lucide-mail',
    tone: 'sky',
    description: 'Reading, composing and external content.',
  },
  {
    value: 'calendar',
    group: 'services',
    label: 'Calendar & contacts',
    icon: 'i-lucide-calendar-days',
    tone: 'emerald',
    description: 'Where new events and contacts go, how often they sync, and event maps.',
  },
  {
    value: 'tags',
    group: 'services',
    label: 'Tags & bundles',
    icon: 'i-lucide-tags',
    tone: 'rose',
    description:
      'Tags mirrored to your mail server, in priority order. Bundles group a day of mail in the card inbox.',
  },
  {
    value: 'ai-provider',
    group: 'ai',
    label: 'AI provider',
    icon: 'i-lucide-cloud',
    tone: 'violet',
    description:
      'Connect Requesty, OpenRouter or another OpenAI-compatible API, and see every model request.',
  },
  {
    value: 'ai',
    group: 'ai',
    label: 'AI tagging',
    icon: 'i-lucide-sparkles',
    tone: 'amber',
    description:
      'Choose models for tag suggestions and Inbox highlights, locally or through your AI provider.',
  },
  {
    value: 'search',
    group: 'ai',
    label: 'Semantic search',
    icon: 'i-lucide-brain-circuit',
    tone: 'blue',
    description: 'Embeddings let you search by meaning, not just keywords.',
  },
  {
    value: 'mcp',
    group: 'ai',
    label: 'MCP access',
    icon: 'i-lucide-plug-zap',
    tone: 'emerald',
    description: 'Whether assistants can reach your data, and the token for local MCP clients.',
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
    description: 'Account changes and administrative actions.',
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
  sessions: 'security',
  privacy: 'mail',
  groupware: 'calendar',
  contacts: 'calendar',
  connections: 'accounts',
  tokens: 'mcp',
  general: 'system',
  admin: 'users',
}
/** The address of a settings page. */
export const settingsPath = (value: string) => `/settings/${settingsSection(value).value}`
export function settingsSection(value: unknown) {
  const name = typeof value === 'string' ? renamed[value] || value : value
  return settingsSections.find(section => section.value === name) || settingsSections[0]
}
