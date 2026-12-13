// Settings → MCP access, the reference's McpSettings.vue: the access switch, connected apps and the
// personal token. The pieces and their state are the MCP page's (features/mcp/McpSettings.tsx,
// state/mcp.ts), so both stay in step.
import { View } from 'nsh'
import { Text } from '../../../ui/text'
import { useWorkspace } from '../../../state/workspace'
import { focusRing } from '../../../ui/theme'
import { ConnectedApps, McpAccessSetting, PersonalToken } from '../../mcp/McpSettings'
import { Note, SettingsGroup } from '../kit'
import { lookClass } from '../../../ui/look'

export function McpSection() {
  const { mcp, navigate } = useWorkspace()
  return <View testID="settings-section-mcp" class="gap-4">
    <View class={lookClass("rounded-card border border-border bg-card px-4 py-3")}><McpAccessSetting /></View>
    <SettingsGroup title="Connected apps" testID="mcp-grants"><ConnectedApps /></SettingsGroup>
    <SettingsGroup title="Personal token"><PersonalToken /></SettingsGroup>
    {mcp.grants.data()?.grants.length ? <View class="flex-row flex-wrap items-center gap-1 px-1">
      <Note>The endpoint, the ChatGPT setup steps and the list of tools are on the</Note>
      <View class={focusRing} role="link" focusable onPress={() => navigate({ view: 'mcp' })}><Text class="text-meta text-primary underline">MCP</Text></View>
      <Note>page.</Note>
    </View> : null}
  </View>
}
