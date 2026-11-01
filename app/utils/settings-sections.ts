export const settingsSections = [
  {
    value: 'account',
    label: 'Account',
    icon: 'i-lucide-circle-user-round',
    tone: 'emerald',
    description: 'Your name, password, two-step sign-in and passkeys.',
  },
  {
    value: 'appearance',
    label: 'Appearance',
    icon: 'i-lucide-palette',
    tone: 'violet',
    description: 'Colours, text size and layout. Saved to your account and applied on every device.',
  },
  {
    value: 'mail',
    label: 'Mail',
    icon: 'i-lucide-mail',
    tone: 'blue',
    description: 'Connections, reading, server labels, special folders and outgoing mail.',
  },
  {
    value: 'groupware',
    label: 'Groupware',
    icon: 'i-lucide-calendar-days',
    tone: 'emerald',
    description: 'Calendars and contacts from Nextcloud or any CalDAV and CardDAV provider.',
  },
  {
    value: 'notifications',
    label: 'Notifications',
    icon: 'i-lucide-bell',
    tone: 'blue',
    description: 'New Inbox mail, delivered to this browser.',
  },
  {
    value: 'privacy',
    label: 'Privacy',
    icon: 'i-lucide-shield-check',
    tone: 'sky',
    description: 'External images and tracking content stay blocked until you allow a sender.',
  },
  {
    value: 'ai-provider',
    label: 'AI provider',
    icon: 'i-lucide-cloud',
    tone: 'violet',
    description:
      'Connect Requesty, OpenRouter or another OpenAI-compatible API, and see every model request.',
  },
  {
    value: 'ai',
    label: 'AI tagging',
    icon: 'i-lucide-sparkles',
    tone: 'amber',
    description: 'A model suggests tags, locally or through your AI provider. Manual choices always win.',
  },
  {
    value: 'search',
    label: 'Semantic search',
    icon: 'i-lucide-brain-circuit',
    tone: 'blue',
    description: 'Embeddings let you search by meaning, not just keywords.',
  },
  {
    value: 'tags',
    label: 'Tags & bundles',
    icon: 'i-lucide-tags',
    tone: 'rose',
    description: 'Labels mirrored to your mail server. Bundles appear as shortcuts above the message list.',
  },
  {
    value: 'general',
    label: 'System',
    icon: 'i-lucide-hard-drive',
    tone: 'neutral',
    description: 'Storage, the local index, background work, the server and your session.',
  },
  {
    value: 'admin',
    label: 'Administration',
    icon: 'i-lucide-shield',
    tone: 'rose',
    description: 'Users, invites and sign-up for this Postroom. Visible to administrators only.',
    adminOnly: true,
  },
  {
    value: 'about',
    label: 'About',
    icon: 'i-lucide-info',
    tone: 'emerald',
    description: 'What Postroom is, how it treats your data, and what it is built with.',
  },
] as const

export function settingsSection(value: unknown) {
  return (
    settingsSections.find(section => section.value === (value === 'connections' ? 'mail' : value)) ||
    settingsSections[0]
  )
}
