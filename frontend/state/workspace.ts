import { batch, context } from 'nsh'
import type { WorkspaceView } from '../data/routes'
import { createActivityState } from './activity'
import { createCalendarState } from './calendar'
import { createContactsState } from './contacts'
import { createCore } from './core'
import type { CoreOptions } from './core'
import { createMailState } from './mail'
import { createMailCardsState } from './mailCards'
import { createChrome } from './chrome'
import { createScrollMemory } from './scroll'
import { createMailDrag } from './drag'
import { createPaneWidths } from './panes'
import { createPaneFocus } from './paneFocus'
import { createMcpState } from './mcp'
import { createDeviceNotifications } from './notifications'
import { createSettingsState } from './settings'
import { createVerification, watchVerification } from './verification'

/**
 * Shared state for one workspace, the counterpart of the reference's Pinia stores and
 * useWorkspace. Components read it with `useWorkspace()`. Each domain gets the same core:
 * the API client, the query cache, the route and notifications. A sensitive change that the
 * server refuses until the user confirms who they are asks and goes again (state/verification.ts).
 */
export function createWorkspace(options: CoreOptions) {
  const verification = createVerification({ passkeys: options.passkeys })
  const core = createCore({ ...options, api: watchVerification(options.api, verification.ask) })
  // Global: the status bar, the sidebar and the drawer read these on every view. Each domain's own
  // queries load while its page is on screen (or another consumer asks), and stop refreshing after.
  const status = core.shared.status()
  const mail = createMailState(core)

  function go(next: WorkspaceView) {
    batch(() => {
      core.navigate(next === 'mail' ? { view: 'mail', mail: mail.mailbox() } : { view: next })
    })
  }

  return {
    ...core, go, status, mail, verification,
    panes: createPaneWidths(),
    paneFocus: createPaneFocus(),
    chrome: createChrome(),
    scroll: createScrollMemory(),
    drag: createMailDrag(),
    cards: createMailCardsState(core, mail),
    calendar: createCalendarState(core),
    contacts: createContactsState(core),
    mcp: createMcpState(core),
    activity: createActivityState(core),
    settings: createSettingsState(core),
    notifications: createDeviceNotifications(core),
  }
}

export type Workspace = ReturnType<typeof createWorkspace>

export const WorkspaceContext = context<Workspace | null>(null)

export function useWorkspace(): Workspace {
  const workspace = WorkspaceContext()
  if (!workspace) throw new Error('useWorkspace() needs a WorkspaceContext.Provider')
  return workspace
}
