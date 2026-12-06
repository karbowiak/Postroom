import { defaultPageMetadata } from '../../shared/page-metadata'
import { settingsSection } from './settings-sections'
import { parseWorkspacePath, type WorkspaceRoute } from './workspace-routes'

type PageMetadata = { title: string; description: string }

const mailPages = {
  inbox: { title: 'Inbox', description: 'Read and organise incoming mail.' },
  all: { title: 'All mail', description: 'Browse and search mail across your archive.' },
  sent: { title: 'Sent', description: 'Review messages you have sent.' },
  junk: { title: 'Junk', description: 'Review unwanted messages in your junk folders.' },
  trash: { title: 'Deleted', description: 'Review messages in your deleted mail folders.' },
  archive: { title: 'Archive', description: 'Browse and search your archived messages.' },
  drafts: { title: 'Drafts', description: 'Continue writing your saved draft messages.' },
  outbox: { title: 'Outbox', description: 'Review queued messages and their delivery status.' },
  review: { title: 'Needs review', description: 'Review AI tag suggestions for your mail.' },
  message: { title: 'Message', description: 'Read a message, manage its tags and view its details.' },
  folder: { title: 'Mail folder', description: 'Browse and organise messages in this folder.' },
  keyword: { title: 'Server keyword', description: 'Browse messages with a mail-server keyword.' },
  files: { title: 'Files', description: 'Find attachments sent and received in your mail.' },
} satisfies Record<string, PageMetadata>

const workspacePages = {
  calendar: { title: 'Calendar', description: 'Browse your calendars, plan events and manage invitations.' },
  contacts: { title: 'Contacts', description: 'Find people and manage contacts across your address books.' },
  mcp: {
    title: 'MCP',
    description: 'Connect an assistant and manage its access to mail, calendars and contacts.',
  },
  activity: {
    title: 'Activity',
    description: 'Follow live sync, indexing, AI tagging and background queues.',
  },
} satisfies Record<string, PageMetadata>

function mailMetadata(mail: WorkspaceRoute['mail']): PageMetadata {
  if (!mail) return mailPages.inbox
  if (mail.kind === 'collection') return mail.collection ? mailPages[mail.collection] : mailPages.all
  if (mail.kind === 'queue') return mail.queue ? mailPages[mail.queue] : mailPages.drafts
  if (mail.kind === 'folder' && mail.folder?.toLowerCase() === 'inbox') return mailPages.inbox
  return mailPages[mail.kind]
}

/** Only allowlisted interface copy: never interpolate account data or arbitrary route/query text. */
export function pageMetadata(path: string, query: Record<string, unknown> = {}): PageMetadata {
  if (path === '/login') {
    return { title: 'Sign in', description: 'Sign in to open your workspace.' }
  }
  if (path === '/oauth/consent') {
    return {
      title: 'Connect an assistant',
      description: 'Review the permissions requested by an MCP client.',
    }
  }
  const route = parseWorkspacePath(path)
  if (!route) return defaultPageMetadata
  if (route.view === 'settings') {
    const section = settingsSection(route.entityId ?? query.section)
    return { title: `${section.label} · Settings`, description: section.description }
  }
  if (route.view === 'mail') {
    // Files reads q as a file name, not a mail search.
    if (route.mail?.kind === 'files') return mailPages.files
    if (typeof query.q === 'string' && query.q.trim()) {
      return {
        title: 'Mail search',
        description: 'Search your mail by keywords, meaning, folder and tags.',
      }
    }
    return mailMetadata(route.mail)
  }
  if (route.entityId) {
    return route.view === 'calendar'
      ? { title: 'Calendar event', description: 'View event details, attendees, reminders and recurrence.' }
      : { title: 'Contact', description: 'View and manage a contact in your address books.' }
  }
  return workspacePages[route.view]
}
