// Settings state: the signed-in session (who is an administrator), the open section and
// appearance, created once per workspace. Each section's own queries live with the section
// (features/settings/sections), keyed under ['settings', …] or the shared keys Mail reads.
import { computed } from 'nsh'
import { settingsSection, settingsSections } from '../data/settings'
import type { SettingsSection, SettingsSectionValue } from '../data/settings'
import { createAppearanceState } from './appearance'
import type { WorkspaceCore } from './core'

export function createSettingsState(core: WorkspaceCore) {
  const appearance = createAppearanceState(core)
  const session = core.queries.query(
    () => ['auth', 'session'],
    () => core.api.get('/api/auth/session'),
    core.initialUser !== undefined ? { initialData: { user: core.initialUser } } : undefined,
  )
  const isAdmin = computed(() => session.data()?.user?.role === 'admin')
  /** Administration is listed (and reachable) only for administrators; the API enforces it regardless. */
  const sections = computed(() => settingsSections.filter(section => section.group !== 'admin' || isAdmin()))
  /** The path's section segment; empty at /settings, where a phone shows the menu. */
  const segment = computed(() => core.route().view === 'settings' ? core.route().entityId ?? '' : '')
  const active = computed<SettingsSection>(() => {
    const section = settingsSection(segment())
    return sections().includes(section) ? section : sections()[0]!
  })

  return {
    appearance, session, isAdmin, sections, segment, active,
    /** Opens a section. Each section is a step in history, as in the reference. */
    open(value: SettingsSectionValue | '') {
      core.navigate(value ? { view: 'settings', entityId: value } : { view: 'settings' })
    },
  }
}

export type SettingsState = ReturnType<typeof createSettingsState>
