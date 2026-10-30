export const workspaceViews = ['mail', 'calendar', 'contacts', 'mcp', 'activity', 'settings'] as const
export type WorkspaceView = (typeof workspaceViews)[number]
export type WorkspaceRoute = {
  view: WorkspaceView
  mail?: {
    kind: 'folder' | 'all' | 'bundle' | 'keyword' | 'review' | 'message'
    folder?: string
    id?: number
    tagId?: number
    keyword?: string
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
    if (!part || part === 'inbox') {
      return rest.length ? null : { view, mail: { kind: 'folder', folder: 'INBOX' } }
    }
    if (part === 'all' && !rest.length) return { view, mail: { kind: 'all' } }
    if (part === 'review' && !rest.length) return { view, mail: { kind: 'review' } }
    if (/^\d+$/.test(part) && Number(part) > 0 && !rest.length) {
      return { view, mail: { kind: 'message', id: Number(part) } }
    }
    if (part === 'bundle' && rest.length === 1 && /^\d+$/.test(rest[0]!) && Number(rest[0]) > 0) {
      return { view, mail: { kind: 'bundle', tagId: Number(rest[0]) } }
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
