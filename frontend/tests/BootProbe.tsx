// Test entry: the shell over fixture data, counting the requests the fixture backend answers.
// A readout lists them (`boot-count`, `boot-requests`).
import { mount, signal, Text, View } from 'nsh'
import { requestUrl } from '../api/client'
import { connect } from '../connect'
import { Shell } from '../shell/Shell'
import { createWorkspace, WorkspaceContext } from '../state/workspace'
import '../ui/fonts'

const seen = signal<string[]>([])

function BootProbe() {
  const workspace = createWorkspace(connect({
    mode: 'fixtures', initialPath: '/mail/inbox',
    onRequest: request => seen.set([...seen(), request.method.toUpperCase() + ' ' + requestUrl(request)]),
  }))
  return <View class="flex-1">
    <View class="flex-row gap-3 px-2">
      <Text testID="boot-count" class="text-tiny">{'requests:' + seen().length}</Text>
      <Text testID="boot-requests" class="text-tiny opacity-0">{seen().join('\n')}</Text>
    </View>
    <WorkspaceContext.Provider value={workspace}><Shell /></WorkspaceContext.Provider>
  </View>
}

mount(BootProbe)
