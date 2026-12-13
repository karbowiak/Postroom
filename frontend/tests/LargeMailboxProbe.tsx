// Test entry: the shell over the generated 5,000-message mailbox, with a readout of every length
// the classic list's rows had (`probe-lengths`), so a test sees the list shrink even for a moment,
// and of the messages the reader asked to render (`probe-renders`). Buttons load the second and third
// pages and open a message on the third (`probe-page-3`), and step down twelve rows 30 ms apart, as a held j
// repeats (`probe-hold-j`), the same on every host.
import { effect, mount, signal, Text, untracked, View } from 'nsh'
import { Window } from 'nsh/desktop'
import { connect } from '../connect'
import { largeStore } from '../fixtures/largeMailbox'
import { Shell } from '../shell/Shell'
import { createWorkspace, WorkspaceContext } from '../state/workspace'
import '../ui/fonts'

const renders = signal<number[]>([])

function LargeMailboxProbe() {
  const workspace = createWorkspace(connect({
    mode: 'fixtures', store: largeStore(5000),
    onRequest: request => { if (request.path === '/api/messages/{id}/render') renders.set([...renders(), Number(request.params.id)]) },
  }))
  const lengths = signal<number[]>([])
  effect(() => {
    const length = workspace.mail.visible().length
    untracked(() => { if (lengths().at(-1) !== length) lengths.set([...lengths(), length]) })
  })
  return <Window id="main" title="Postroom" defaultSize={{ width: 1180, height: 760 }} closeOnEscape={false}>
    <WorkspaceContext.Provider value={workspace}>
      <View class="flex-1">
        <View class="flex-row gap-3 px-2">
          <Text testID="probe-page-3" role="button" class="text-tiny"
            onPress={() => void workspace.mail.loadMore().then(() => workspace.mail.loadMore()).then(() => workspace.mail.open(10252))}>page 3</Text>
          <Text testID="probe-hold-j" role="button" class="text-tiny"
            onPress={() => { for (let i = 0; i < 12; i++) setTimeout(() => workspace.mail.step(1), i * 30) }}>hold j</Text>
        </View>
        <Shell />
        <Text testID="probe-lengths" class="absolute bottom-0 right-0 text-tiny opacity-0">{'lengths:' + lengths().join(',')}</Text>
        <Text testID="probe-renders" class="absolute bottom-0 left-0 text-tiny opacity-0">{'renders:' + renders().join(',')}</Text>
      </View>
    </WorkspaceContext.Provider>
  </Window>
}

mount(LargeMailboxProbe)
