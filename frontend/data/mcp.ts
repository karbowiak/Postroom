// The MCP page's static content, ported from the reference's ConnectView.vue, and the helpers
// its state uses.

/**
 * The backend origin in fixture mode. The reference reads the MCP URL from /api/status
 * (`status.mcp.url`); the contract's UserStatus has no such field, so the page derives the
 * endpoint from the backend origin instead.
 */
export const fixtureOrigin = 'http://localhost:3010'

/** The MCP endpoint a client connects to: `<backend origin>/mcp`. */
export function mcpEndpoint(origin = fixtureOrigin) {
  return origin.replace(/\/+$/, '') + '/mcp'
}

/** A plain-HTTP endpoint only reaches local clients; ChatGPT needs HTTPS. */
export const isLocalEndpoint = (url: string) => url.startsWith('http:')

export type ToolTone = 'emerald' | 'amber' | 'sky' | 'violet'
export type ToolIcon = 'mail' | 'pencil' | 'calendar' | 'contacts' | 'activity'

export interface ToolGroup {
  label: string
  icon: ToolIcon
  tone: ToolTone
  tools: { name: string; description: string }[]
}

export const toolGroups: ToolGroup[] = [
  {
    label: 'Mail', icon: 'mail', tone: 'emerald',
    tools: [
      { name: 'mail_search', description: 'Search by keyword, meaning or both, with folder and tag filters' },
      { name: 'mail_get', description: 'Read a message as clean text with its tags' },
      { name: 'mail_folders', description: 'List folders with message and unread counts' },
      { name: 'mail_drafts / mail_inspect', description: 'Read drafts, original headers, HTML source and MIME metadata' },
      { name: 'mail_tags', description: 'Local tags, bundles and server keywords' },
      { name: 'mail_attachment_get / mail_labels_selection', description: 'Attachment bytes and folder-scoped label counts' },
    ],
  },
  {
    label: 'Mail changes', icon: 'pencil', tone: 'amber',
    tools: [
      { name: 'mail_mark_read / mail_set_flag', description: 'Set read state and flags' },
      { name: 'mail_move', description: 'Archive, trash, junk or move mail' },
      { name: 'mail_label_create / mail_label_change', description: 'Create and apply labels mirrored as IMAP keywords' },
      { name: 'mail_draft_create / mail_draft_save', description: 'Prepare and edit drafts without sending' },
      { name: 'mail_send / mail_send_cancel', description: 'Submit reviewed drafts or undo queued sends' },
      { name: 'mail_label_update / mail_label_delete / mail_label_retry', description: 'Maintain labels and retry server mirroring' },
      { name: 'mail_draft_attachment_add / mail_draft_sync / mail_draft_delete', description: 'Attach files, save to IMAP and discard drafts' },
    ],
  },
  {
    label: 'Calendar', icon: 'calendar', tone: 'sky',
    tools: [
      { name: 'calendar_list', description: 'List the calendars synced from your provider' },
      { name: 'calendar_events', description: 'Events in a date range, with recurrences expanded' },
      { name: 'calendar_search / calendar_get', description: 'Search across all dates and read full versioned objects' },
      { name: 'calendar_create / calendar_update / calendar_delete', description: 'Events, recurrence instances, attendees and reminders' },
      { name: 'calendar_object_put / calendar_free_busy', description: 'Full iCalendar, tasks, timezones and server availability' },
      { name: 'calendar_capabilities / calendar_dav_read / calendar_dav_write', description: 'Server capabilities, calendar management, sharing and extensions' },
    ],
  },
  {
    label: 'Contacts', icon: 'contacts', tone: 'violet',
    tools: [
      { name: 'contacts_search', description: 'Find people by name, company, email or phone' },
      { name: 'contacts_get', description: 'Read every detail of one contact' },
      { name: 'contacts_create / contacts_update / contacts_delete', description: 'Versioned contact editing, photos and custom fields' },
      { name: 'contacts_duplicates / contacts_merge_preview / contacts_merge', description: 'Find duplicates and apply reviewed merges' },
      { name: 'contacts_groups / contacts_group_change', description: 'Contact group membership' },
      { name: 'contacts_address_books / contacts_field_schema / contacts_object_put', description: 'Address books, field discovery and full vCards' },
      { name: 'contacts_capabilities / contacts_dav_read / contacts_dav_write', description: 'Server capabilities, address-book management, sharing and extensions' },
    ],
  },
  {
    label: 'System', icon: 'activity', tone: 'amber',
    tools: [{ name: 'index_status', description: 'Sync, indexing and embedding progress' }],
  },
]

export const setupSteps = [
  'In ChatGPT on the web, open Plugins and select + → Add custom MCP server.',
  'Paste the endpoint above and choose OAuth with dynamic client registration.',
  'Sign in to Postroom when it asks.',
  'Choose read access, mail changes/sending, calendar writes and contact writes separately. Configure your client to ask before writes.',
]

/** The personal token's optional permissions, as IssueOptions names them. */
export const tokenPermissions = [
  { key: 'write', label: 'Allow mail changes', description: 'Read state, flags, labels, moving mail and drafts.' },
  { key: 'send', label: 'Allow sending mail', description: 'Includes mail changes. Your MCP client controls per-action confirmation.' },
  { key: 'calendarWrite', label: 'Allow calendar changes', description: 'Events, recurrence, tasks, attendee invitations, calendar management and sharing.' },
  { key: 'contactsWrite', label: 'Allow contact changes', description: 'Contacts, reviewed merges, groups, address books and sharing.' },
] as const

export type TokenPermission = (typeof tokenPermissions)[number]['key']

/** The status pill: the reference shows Ready, Access off or Unavailable. */
export function accessStatus(enabled: boolean | undefined, reachable: boolean) {
  if (enabled === false) return 'Access off'
  return reachable && enabled ? 'Ready' : 'Unavailable'
}
