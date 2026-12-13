// Workspace addresses, ported from the Nuxt reference (app/utils/workspace-routes.ts).
// The path carries the view, the mailbox and the open message, as in the reference.
import type { MailCollection } from './mail'

export const workspaceViews = ['mail', 'calendar', 'contacts', 'mcp', 'activity', 'settings'] as const
export type WorkspaceView = (typeof workspaceViews)[number]
export type WorkspaceRoute = {
  view: WorkspaceView
  mail?: {
    kind: 'folder' | 'all' | 'keyword' | 'review' | 'message' | 'collection' | 'queue' | 'files'
    folder?: string
    /** One mail account's folder or special mailbox; without it, the unified one. */
    mailAccountId?: number
    id?: number
    tagId?: number
    keyword?: string
    collection?: MailCollection
    queue?: 'drafts' | 'outbox'
    queueItem?: string
  }
  entityId?: string
  /** A calendar event open in its dialog (/calendar/<id>/open) rather than its card. */
  expanded?: boolean
}
export type MailRoute = NonNullable<WorkspaceRoute['mail']>

const mailRoutes: Record<string, MailRoute> = {
  inbox: { kind: 'folder', folder: 'INBOX' },
  all: { kind: 'all' },
  review: { kind: 'review' },
  files: { kind: 'files' },
  sent: { kind: 'collection', collection: 'sent' },
  junk: { kind: 'collection', collection: 'junk' },
  deleted: { kind: 'collection', collection: 'trash' },
  archive: { kind: 'collection', collection: 'archive' },
}

/** Files, the attachments in all mail, is a mail view. /files is its old address. */
export const mailFilesPath = '/mail/files'

export function workspacePath(view: string) {
  if (view === 'files') return mailFilesPath
  return view === 'mail' ? '/mail/inbox' : view === 'mcp' ? '/connect' : `/${view}`
}

/** Scopes a mail path to one account: /mail/account/<id>/…, e.g. /mail/account/2/all for its All mail. */
function inAccount(path: string, mailAccountId?: number) {
  return mailAccountId ? path.replace(/^\/mail\//, `/mail/account/${mailAccountId}/`) : path
}

export function mailFolderPath(folder: string, mailAccountId?: number) {
  return inAccount(
    !folder
      ? '/mail/all'
      : folder.toLowerCase() === 'inbox'
        ? '/mail/inbox'
        : '/mail/folder/' + folder.split('/').map(encodeURIComponent).join('/'),
    mailAccountId,
  )
}

export function mailMessagePath(id: number) {
  return `/mail/${id}`
}

export function mailCollectionPath(collection: MailCollection, mailAccountId?: number) {
  return inAccount(`/mail/${collection === 'trash' ? 'deleted' : collection}`, mailAccountId)
}

export function mailQueuePath(queue: 'drafts' | 'outbox', item?: string) {
  if (!item) return `/mail/${queue}`
  const [kind, id] = item.split(':')
  return kind === 'mail' ? `/mail/${queue}/mail/${id}` : `/mail/${queue}/${id}`
}

/** The path for a mail route: the inverse of `parseWorkspacePath` for the kinds the shell opens. */
export function mailRoutePath(mail: MailRoute) {
  if (mail.kind === 'message' && mail.id) return mailMessagePath(mail.id)
  let path: string
  if (mail.kind === 'collection' && mail.collection) path = mailCollectionPath(mail.collection, mail.mailAccountId)
  else if (mail.kind === 'queue' && mail.queue) path = mailQueuePath(mail.queue, mail.queueItem)
  else if (mail.kind === 'all') path = inAccount('/mail/all', mail.mailAccountId)
  else if (mail.kind === 'folder') path = mailFolderPath(mail.folder ?? 'INBOX', mail.mailAccountId)
  else if (mail.kind === 'keyword' && mail.keyword) path = `/mail/keyword/${encodeURIComponent(mail.keyword)}`
  else path = `/mail/${mail.kind}`
  if (mail.tagId && mail.kind !== 'files') return `/mail/bundle/${mail.tagId}${path.slice('/mail'.length)}`
  return path
}

export function routePath(route: WorkspaceRoute) {
  if (route.view === 'mail' && route.mail) return mailRoutePath(route.mail)
  const base = workspacePath(route.view)
  if (!route.entityId) return base
  return `${base}/${encodeURIComponent(route.entityId)}` + (route.view === 'calendar' && route.expanded ? '/open' : '')
}

function positiveId(value: string) {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0
}

function parseQueueRoute(queue: 'drafts' | 'outbox', rest: string[]): MailRoute | null {
  if (!rest.length) return { kind: 'queue', queue }
  if (rest.length === 1 && /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(rest[0]!)) {
    return { kind: 'queue', queue, queueItem: 'draft:' + rest[0] }
  }
  if (rest.length === 2 && rest[0] === 'mail' && /^[1-9]\d*$/.test(rest[1]!) && positiveId(rest[1]!)) {
    return { kind: 'queue', queue, queueItem: 'mail:' + rest[1] }
  }
  return null
}

/** A bundle narrows a mailbox to one tag: /mail/bundle/<tag>/<mailbox>. Files has no bundles. */
function parseBundleRoute([tagId, ...scope]: string[]): MailRoute | null {
  if (!tagId || !/^[1-9]\d*$/.test(tagId) || !positiveId(tagId) || scope[0] === 'bundle') return null
  const target = parseWorkspacePath('/mail/' + scope.map(encodeURIComponent).join('/'))
  return target?.mail && target.mail.kind !== 'files' ? { ...target.mail, tagId: Number(tagId) } : null
}

function parseMailRoute(part: string | undefined, rest: string[]): MailRoute | null {
  if (part === 'bundle') return parseBundleRoute(rest)
  if (part === 'account') {
    const [id, ...scope] = rest
    if (!id || !positiveId(id) || !scope.length) return null
    const target = parseMailRoute(scope[0], scope.slice(1))
    return target && ['folder', 'collection', 'all'].includes(target.kind)
      ? { ...target, mailAccountId: Number(id) }
      : null
  }
  if (part === 'drafts' || part === 'outbox') return parseQueueRoute(part, rest)
  if (part === 'keyword' && rest.length === 1) return { kind: 'keyword', keyword: rest[0] }
  if (part === 'folder' && rest.length && rest.every(Boolean)) {
    return { kind: 'folder', folder: rest.join('/') }
  }
  if (rest.length) return null
  if (!part) return { kind: 'folder', folder: 'INBOX' }
  if (Object.hasOwn(mailRoutes, part)) return { ...mailRoutes[part]! }
  return positiveId(part) ? { kind: 'message', id: Number(part) } : null
}

export function parseWorkspacePath(path: string): WorkspaceRoute | null {
  let segments: string[]
  try {
    segments = path.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }
  const [segment, part, ...rest] = segments
  const view = segment === 'connect' ? 'mcp' : segment
  if (!view) return { view: 'mail', mail: { kind: 'folder', folder: 'INBOX' } }
  if (!workspaceViews.includes(view as WorkspaceView)) return null
  if (view === 'mail') {
    const mail = parseMailRoute(part, rest)
    return mail ? { view, mail } : null
  }
  if ((view === 'calendar' || view === 'contacts') && segments.length === 2) return { view, entityId: part }
  if (view === 'calendar' && segments.length === 3 && rest[0] === 'open') return { view, entityId: part, expanded: true }
  // Settings pages: /settings/<section>, e.g. /settings/accounts.
  if (view === 'settings' && segments.length === 2 && /^[a-z][a-z-]*$/.test(part!)) {
    return { view, entityId: part }
  }
  return segments.length === 1 ? { view: view as WorkspaceView } : null
}
