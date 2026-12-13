// Test entry: the app over fixture data (with 40 ms of latency per response) and switches that make
// the fixture backend answer mail actions and folder changes as running, partial, failed or uncertain.
import { mount, Text, View } from 'nsh'
import { Window } from 'nsh/desktop'
import { connect } from '../connect'
import { createFixtureStore } from '../fixtures/store'
import { Shell } from '../shell/Shell'
import { createWorkspace, WorkspaceContext } from '../state/workspace'
import '../ui/fonts'

const store = createFixtureStore()

function Switch(props: { id: string; set: () => void }) {
  return <Text testID={'probe-' + props.id} role="button" onPress={props.set} class="text-tiny">{props.id}</Text>
}

function MailActionStates() {
  const workspace = createWorkspace(connect({ mode: 'fixtures', store, latency: 40 }))
  return <Window id="main" title="Postroom" defaultSize={{ width: 1440, height: 900 }} closeOnEscape={false}>
    <WorkspaceContext.Provider value={workspace}>
      <View class="flex-1">
        <View class="flex-row gap-3 px-2">
          <Switch id="running" set={() => { store.mail.actionOutcome = { state: 'running', polls: 1 } }} />
          <Switch id="partial" set={() => { store.mail.actionOutcome = { state: 'partial' } }} />
          <Switch id="failed" set={() => { store.mail.actionOutcome = { state: 'failed' } }} />
          <Switch id="uncertain" set={() => { store.mail.actionOutcome = { state: 'uncertain' } }} />
          <Switch id="folder-running" set={() => { store.mail.folderOutcome = 'running' }} />
          <Switch id="folder-failed" set={() => { store.mail.folderOutcome = 'failed' }} />
        </View>
        <Shell />
      </View>
    </WorkspaceContext.Provider>
  </Window>
}

mount(MailActionStates)
