// Test entry: the shell on the Inbox's date list, with a readout of the selection, the open message
// and the list's summary.
import { mount, Text, View } from 'nsh'
import { connect } from '../connect'
import { Shell } from '../shell/Shell'
import { createWorkspace, WorkspaceContext } from '../state/workspace'
import '../ui/fonts'

function MailCardsProbe() {
  const workspace = createWorkspace(connect({ mode: 'fixtures', initialPath: '/mail/inbox' }))
  const { cards, mail } = workspace
  return <View class="flex-1">
    <View class="flex-row gap-3 px-2">
      <Text testID="probe-selected" class="text-tiny">{'selected:' + mail.selected().join(',')}</Text>
      <Text testID="probe-reader" class="text-tiny">{'reader:' + (mail.readerId() ?? '')}</Text>
      <Text testID="probe-summary" class="text-tiny">{'summary:' + cards.summary()}</Text>
    </View>
    <WorkspaceContext.Provider value={workspace}><Shell /></WorkspaceContext.Provider>
  </View>
}

mount(MailCardsProbe)
