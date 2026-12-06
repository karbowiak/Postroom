export const mcpViews = {
  'mail-list': 'Mail results',
  'mail-reader': 'Message',
  agenda: 'Calendar events',
  contacts: 'Contacts',
} as const

export type McpView = keyof typeof mcpViews
export const mcpViewUri = (view: McpView) => `ui://postroom/${view}`
