import type { MailCollection } from '../../shared/mail-folders'
export const workspaceViews = ['mail', 'calendar', 'contacts', 'mcp', 'activity', 'settings'] as const
export type WorkspaceView = (typeof workspaceViews)[number]
export type WorkspaceRoute = {
  view: WorkspaceView
  mail?: {
    kind: 'folder' | 'all' | 'keyword' | 'review' | 'message' | 'collection' | 'queue'
    folder?: string
    id?: number
    tagId?: number
    keyword?: string
    collection?: MailCollection
    queue?: 'drafts' | 'outbox'
    queueItem?: string
  }
  entityId?: string
}
type MailRoute = NonNullable<WorkspaceRoute['mail']>
const mailRoutes: Record<string, MailRoute> = {
  inbox: { kind: 'folder', folder: 'INBOX' },
  all: { kind: 'all' },
  review: { kind: 'review' },
  sent: { kind: 'collection', collection: 'sent' },
  junk: { kind: 'collection', collection: 'junk' },
  deleted: { kind: 'collection', collection: 'trash' },
  archive: { kind: 'collection', collection: 'archive' },
}
export function workspacePath(view: string) {
  return view === 'mail' ? '/mail/inbox' : view === 'mcp' ? '/connect' : `/${view}`
}
export function mailFolderPath(folder: string) {
  return !folder
    ? '/mail/all'
    : folder.toLowerCase() === 'inbox'
      ? '/mail/inbox'
      : '/mail/folder/' + folder.split('/').map(encodeURIComponent).join('/')
}
export function mailMessagePath(id: number) {
  return `/mail/${id}`
}
export function mailBundlePath(tagId: number | undefined, path = '/mail/inbox') {
  const scope = path
    .replace(/^\/mail\/bundle\/[1-9]\d*(?=\/|[?#]|$)/, '/mail')
    .replace(/^\/mail(?=[?#]|$)/, '/mail/inbox')
  return tagId ? scope.replace(/^\/mail\//, `/mail/bundle/${tagId}/`) : scope
}
export function mailCollectionPath(collection: MailCollection) {
  return `/mail/${collection === 'trash' ? 'deleted' : collection}`
}
export function mailQueuePath(queue: 'drafts' | 'outbox', item?: string) {
  if (!item) return `/mail/${queue}`
  const [kind, id] = item.split(':')
  return kind === 'mail' ? `/mail/${queue}/mail/${id}` : `/mail/${queue}/${id}`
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
function parseMailRoute(part: string | undefined, rest: string[]): MailRoute | null {
  if (part === 'bundle') {
    const [tagId, ...scope] = rest
    if (!tagId || !/^[1-9]\d*$/.test(tagId) || !positiveId(tagId) || scope[0] === 'bundle') return null
    const target = parseWorkspacePath('/mail/' + scope.map(encodeURIComponent).join('/'))
    return target?.mail ? { ...target.mail, tagId: Number(tagId) } : null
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
  return segments.length === 1 ? { view: view as WorkspaceView } : null
}
