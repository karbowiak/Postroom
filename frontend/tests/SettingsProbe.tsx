// Test entry: the shell on /settings with a readout of the workspace path, so tests can check the
// route each settings section opens.
import { mount, Text, View } from 'nsh'
import { connect } from '../connect'
import { Shell } from '../shell/Shell'
import { createWorkspace, WorkspaceContext } from '../state/workspace'
import '../ui/fonts'

function SettingsProbe() {
  const workspace = createWorkspace(connect({ mode: 'fixtures', initialPath: '/settings' }))
  return <View class="flex-1">
    <Text testID="probe-path" class="text-tiny">{'path:' + workspace.path()}</Text>
    <WorkspaceContext.Provider value={workspace}><Shell /></WorkspaceContext.Provider>
  </View>
}

mount(SettingsProbe)
