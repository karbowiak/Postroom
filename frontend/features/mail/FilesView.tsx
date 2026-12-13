import { computed, Scroll, signal, View } from 'nsh'
import { Text } from '../../ui/text'
import type { ViewRef } from 'nsh/types'
import type { Schemas } from '../../api/client'
import { errorMessage } from '../../api/errors'
import filters from '../../assets/icons/sliders-horizontal.svg'
import { fileSize } from '../../data/format'
import { mailListDate, mailSender } from '../../data/mail'
import { useWorkspace } from '../../state/workspace'
import { Button, Select, TextField } from '../../ui/controls'
import { icon } from '../../ui/icons'
import { EmptyState } from '../../ui/layout'
import { Icon, Pane, Spacer } from '../../ui/primitives'
import { isPhone, tokenColor, focusRing } from '../../ui/theme'
import { fileKinds } from './fileKinds'
import { lookClass } from '../../ui/look'

type Kind = Schemas['MailFileKind']
const filterKinds: readonly Kind[] = ['pdf', 'image', 'document', 'spreadsheet', 'archive', 'other']


/** Files, the reference's FilesView: every attachment in the archive, filtered and sorted. */
export function FilesView() {
  const { api, queries, mail, now, paneFocus } = useWorkspace()
  const query = signal('')
  const kind = signal<Kind | 'all'>('all')
  const direction = signal<'all' | 'received' | 'sent'>('all')
  const sort = signal<'date' | 'name' | 'size'>('date')
  const person = signal('')
  const more = signal(false)
  const filter = () => ({
    ...(query().trim() ? { query: query().trim() } : {}), ...(kind() !== 'all' ? { kind: kind() as Kind } : {}),
    ...(direction() !== 'all' ? { direction: direction() as 'received' | 'sent' } : {}), ...(person().trim() ? { person: person().trim() } : {}),
    sort: sort(), order: (sort() === 'name' ? 'asc' : 'desc') as 'asc' | 'desc', limit: 100,
  })
  const files = queries.query(() => ['mail', 'files', filter()], () => api.get('/api/files', { query: filter() }), { keepPrevious: true })
  // A file's message opens in All mail, so the list and reader replace Files.
  const openMessage = (id: number, placementId: number) => { mail.mailbox.set({ kind: 'all' }); mail.open(id, placementId) }
  const filtered = () => Object.keys(filter()).length > 3
  const viewState = computed(() => files.data()?.files.length ? 'list' : files.loading() ? 'loading' : files.error() ? 'error' : 'empty')
  let firstFile: ViewRef | undefined
  paneFocus.paneStop('list', () => firstFile)
  return <Pane testID="files-view" region="Files" onFocusIn={() => paneFocus.focusedPane.set('list')} class="flex-1 min-w-0">
    <View class="gap-3 px-5 pt-4 pb-3 border-b border-border">
      <View class="flex-row items-center gap-2">
        <Text class="text-page font-bold text-foreground-strong">Files</Text>
        <Text class="text-small text-muted-foreground">{`${files.data()?.total ?? 0} ${files.data()?.total === 1 ? 'file' : 'files'}`}</Text>
      </View>
      <View class="flex-row items-center gap-2 flex-wrap">
        <Select value={kind()} label="File type" class="w-[170px]" change={value => kind.set(value as Kind | 'all')}
          items={[{ value: 'all', label: 'All files' }, ...filterKinds.map(value => ({ value, label: fileKinds[value].label }))]} />
        <TextField value={query()} change={query.set} icon={icon.search} placeholder="Search file names and messages" class="flex-1 min-w-[220px]" testID="files-search" />
        <Button label={isPhone() ? undefined : 'Filters'} icon={filters} variant={more() ? 'soft' : 'outline'} tone="neutral" accessibilityLabel="Filters" press={() => more.set(!more())} />
      </View>
      {more() ? <View class="flex-row items-center gap-2 flex-wrap">
        <Select value={direction()} label="Sent or received" class="w-[160px]" change={value => direction.set(value as 'all' | 'received' | 'sent')}
          items={[{ value: 'all', label: 'Sent and received' }, { value: 'received', label: 'Received' }, { value: 'sent', label: 'Sent' }]} />
        <TextField value={person()} change={person.set} placeholder="From or to" class="w-[200px]" />
        <Select value={sort()} label="Sort" class="w-[150px]" change={value => sort.set(value as 'date' | 'name' | 'size')}
          items={[{ value: 'date', label: 'Newest first' }, { value: 'name', label: 'Name' }, { value: 'size', label: 'Largest first' }]} />
      </View> : null}
    </View>
    {viewState() === 'list' ? <Scroll class="flex-1"><View class="py-2">
      {files.data()!.files.map((file, idx) => <View ref={idx === 0 ? r => { firstFile = r } : undefined} role="button" focusable testID={`file-${file.messageId}-${file.part}`} accessibilityLabel={file.filename}
        onPress={() => openMessage(file.messageId, file.placementId)} class={lookClass(focusRing + ' flex-row items-center gap-3 mx-2 px-3 py-2.5 rounded-row hover:bg-hover')}>
        <View class={lookClass(`w-10 h-10 rounded-row items-center justify-center bg-${fileKinds[file.kind].tone}/12`)}>
          <Icon src={fileKinds[file.kind].icon} size={19} color={tokenColor(fileKinds[file.kind].tone)} />
        </View>
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-body font-medium text-foreground-strong truncate">{file.filename}</Text>
          <Text class="text-small text-muted-foreground truncate">{`${file.sent ? 'To ' + mailSender(file.recipients).name : mailSender(file.sender).name} · ${file.subject}`}</Text>
        </View>
        {isPhone() ? null : <Text class="text-meta text-muted-foreground w-24 text-right">{mailListDate(file.date, now())}</Text>}
        <Text class="text-meta text-muted-foreground w-16 text-right tabular-nums">{fileSize(file.size)}</Text>
      </View>)}
    </View></Scroll>
      : viewState() === 'error' ? <EmptyState icon={icon.alert} title="Could not load files" description={errorMessage(files.error())}
          action={<Button label="Retry" variant="soft" press={() => void files.refetch()} />} />
        : <EmptyState icon={filtered() ? icon.searchX : icon.clip} title={viewState() === 'loading' ? 'Loading…' : filtered() ? 'No files match these filters' : 'No files yet'}
            description={filtered() ? 'Change or clear the filters.' : 'Attachments from your mail appear here.'} />}
    <Spacer />
  </Pane>
}
