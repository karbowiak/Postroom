// Navigation labels for the workspace views.
import type { WorkspaceView } from './routes'

export const viewLabels: Record<WorkspaceView, string> = {
  mail: 'Mail', calendar: 'Calendar', contacts: 'Contacts', mcp: 'MCP', activity: 'Activity', settings: 'Settings',
}
/** Left of the search field in the top bar. The rest sit on the right. */
export const primaryViews: readonly WorkspaceView[] = ['mail', 'calendar', 'contacts']
export const secondaryViews: readonly WorkspaceView[] = ['mcp', 'activity', 'settings']
