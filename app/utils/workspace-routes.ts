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
    if (part === 'bundle') {
      const [tagId, ...scope] = rest
      if (!tagId || !/^[1-9]\d*$/.test(tagId) || scope[0] === 'bundle') return null
      const target = parseWorkspacePath('/mail/' + scope.map(encodeURIComponent).join('/'))
      return target?.mail ? { ...target, mail: { ...target.mail, tagId: Number(tagId) } } : null
    }
    if (!part || part === 'inbox') {
      return rest.length ? null : { view, mail: { kind: 'folder', folder: 'INBOX' } }
    }
    if (part === 'all' && !rest.length) return { view, mail: { kind: 'all' } }
    if (['sent', 'junk', 'deleted', 'archive'].includes(part) && !rest.length) {
      return {
        view,
        mail: { kind: 'collection', collection: (part === 'deleted' ? 'trash' : part) as MailCollection },
      }
    }
    if (part === 'drafts' || part === 'outbox') {
      if (!rest.length) return { view, mail: { kind: 'queue', queue: part } }
      const queueItem =
        rest.length === 1 && /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(rest[0]!)
          ? 'draft:' + rest[0]
          : rest.length === 2 && rest[0] === 'mail' && /^[1-9]\d*$/.test(rest[1]!)
            ? 'mail:' + rest[1]
            : null
      return queueItem ? { view, mail: { kind: 'queue', queue: part, queueItem } } : null
    }
    if (part === 'review' && !rest.length) return { view, mail: { kind: 'review' } }
    if (/^\d+$/.test(part) && Number(part) > 0 && !rest.length) {
      return { view, mail: { kind: 'message', id: Number(part) } }
    }
    if (part === 'keyword' && rest.length === 1) return { view, mail: { kind: 'keyword', keyword: rest[0] } }
    if (part === 'folder' && rest.length && rest.every(Boolean)) {
      return { view, mail: { kind: 'folder', folder: rest.join('/') } }
    }
    return null
  }
  if ((view === 'calendar' || view === 'contacts') && segments.length === 2) return { view, entityId: part }
  return segments.length === 1 ? { view: view as WorkspaceView } : null
}
