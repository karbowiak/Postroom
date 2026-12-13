// Test entry: Settings over one fixture store, with a button that starts a fresh workspace (a new
// query cache and state, as after a reload) against the same store, so tests can check what was saved.
import { mount, signal, Text, View } from 'nsh'
import { connect } from '../connect'
import { createFixtureStore } from '../fixtures/store'
import { Shell } from '../shell/Shell'
import { createWorkspace, WorkspaceContext } from '../state/workspace'
import '../ui/fonts'

const store = createFixtureStore()

function Workspace(props: { path: string }) {
  const workspace = createWorkspace(connect({ mode: 'fixtures', store, initialPath: props.path }))
  return <WorkspaceContext.Provider value={workspace}><Shell /></WorkspaceContext.Provider>
}

function SettingsReload() {
  const generation = signal(0)
  const path = signal('/settings/appearance')
  return <View class="flex-1">
    <View class="flex-row gap-2">
      <Text testID="reload" role="button" class="text-tiny" onPress={() => generation.set(generation() + 1)}>{'reload ' + generation()}</Text>
      <Text testID="reload-mail" role="button" class="text-tiny" onPress={() => { path.set('/settings/mail'); generation.set(generation() + 1) }}>reload mail</Text>
      <Text testID="reload-accounts" role="button" class="text-tiny" onPress={() => { path.set('/settings/accounts'); generation.set(generation() + 1) }}>reload accounts</Text>
    </View>
    {/* Each generation mounts a new workspace; the old one and its state are disposed. */}
    <View class="flex-1">{(() => { generation(); return <Workspace path={path()} /> })()}</View>
  </View>
}

mount(SettingsReload)
