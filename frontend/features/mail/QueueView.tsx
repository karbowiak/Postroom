import { computed, Scroll, signal, View } from 'nsh'
import { Text } from '../../ui/text'
import type { ViewRef } from 'nsh/types'
import { createPagedQuery } from '../../state/paged'
import type { Schemas } from '../../api/client'
import { errorMessage } from '../../api/errors'
import alertIcon from '../../assets/icons/circle-alert.svg'
import pen from '../../assets/icons/square-pen.svg'
import sendIcon from '../../assets/icons/send.svg'
import trash from '../../assets/icons/trash-2.svg'
import refresh from '../../assets/icons/refresh-cw.svg'
import { mailListDate } from '../../data/mail'
import { useWorkspace } from '../../state/workspace'
import { Badge, Button, TextField } from '../../ui/controls'
import type { Tone } from '../../ui/controls'
import { icon } from '../../ui/icons'
import { EmptyState } from '../../ui/layout'
import { Pane, Spacer } from '../../ui/primitives'
import { isPhone, focusRing } from '../../ui/theme'
import { useComposer } from '../../state/composer'
import { plural } from '../../data/format'
import { lookClass } from '../../ui/look'

type Queue = 'drafts' | 'outbox'
const pageSize = 50
const stateLabels: Record<Schemas['DraftState'], { label: string; tone: Tone }> = {
  draft: { label: 'Draft', tone: 'neutral' }, queued: { label: 'Queued', tone: 'info' }, sending: { label: 'Sending', tone: 'info' },
  uncertain: { label: 'Uncertain', tone: 'warning' }, 'sent-unfiled': { label: 'Sent, not filed', tone: 'warning' }, sent: { label: 'Sent', tone: 'success' },
}

/** Drafts and Outbox, the reference's MailQueueView: a filtered list and a preview with its actions. */
export function QueueView(props: { queue: Queue }) {
  const { api, queries, now, toasts, panes, paneFocus, mail } = useWorkspace()
  const { composer } = useComposer()
  const filter = signal('')
  const selectedId = signal<string | null>(null)
  // A page at a time (GET /api/mail-queue), filtered by the server; "Show more" appends the next.
  const list = queries.query(() => ['mail', 'drafts', 'queue', props.queue, filter().trim()],
    key => api.get('/api/mail-queue', { query: { queue: props.queue, limit: pageSize, ...(key[4] ? { query: key[4] as string } : {}) } }), { keepPrevious: true })
  const paged = createPagedQuery({
    first: list,
    scopeId: () => JSON.stringify([props.queue, filter().trim()]),
    rows: page => page.messages,
    cursor: page => page.nextOffset,
    fetchPage: (offset: number) => api.get('/api/mail-queue', { query: { queue: props.queue, offset, limit: pageSize, ...(filter().trim() ? { query: filter().trim() } : {}) } }),
    onLoadMoreError: error => toasts.notify({ title: 'Could not load more messages', description: errorMessage(error), tone: 'error' }),
  })
  const { loadingMore, loadMore } = paged
  const rows = () => paged.pages().flat()
  const next = paged.nextCursor
  /** A local draft or outbox row opens in the preview; the provider's own copy opens as mail. */
  const choose = (row: Schemas['MailQueueItem']) => row.kind === 'message' ? mail.open(row.messageId, row.placementId) : selectedId.set(row.draftId)
  const detail = queries.query(() => selectedId() ? ['mail', 'drafts', selectedId()] : false, () => api.get('/api/drafts/{id}', { params: { id: selectedId()! } }))
  const remove = queries.mutation((draft: Schemas['Draft']) => api.delete('/api/drafts/{id}', { params: { id: draft.id }, query: { revision: draft.revision } }),
    { invalidates: () => [['mail', 'drafts'], ['status']] })
  // Both change the Drafts and Outbox counts in GET /api/status `mail.queues`.
  const cancel = queries.mutation((id: string) => api.post('/api/drafts/{id}/cancel', { params: { id } }), { invalidates: () => [['mail', 'drafts'], ['status']] })
  const title = () => props.queue === 'drafts' ? 'Drafts' : 'Outbox'
  const showList = computed(() => !isPhone() || !selectedId())
  const showDetail = computed(() => !isPhone() || !!selectedId())
  let listStop: ViewRef | undefined
  let detailStop: ViewRef | undefined
  paneFocus.paneStop('list', () => showList() ? listStop : undefined)
  paneFocus.paneStop('reader', () => showDetail() ? detailStop : undefined)
  return <View testID={'queue-' + props.queue} class={'flex-1 flex-row min-w-0 ' + (isPhone() ? 'gap-2' : 'gap-3')}>
    {showList() ? <Pane region={title()} onFocusIn={() => paneFocus.focusedPane.set('list')} class={isPhone() ? 'flex-1' : 'shrink-0'}>
      <View style={{ width: isPhone() ? undefined : panes.list() }} class="flex-1">
        <View class="gap-2.5 px-4 pt-4 pb-3 border-b border-border">
          <View class="flex-row items-center gap-2">
            <Text class="text-page font-bold text-foreground-strong">{title()}</Text>
            <Button ref={r => { listStop = r }} icon={refresh} variant="ghost" tone="neutral" size="xs" accessibilityLabel="Refresh messages" press={() => void list.refetch()} />
          </View>
          <Text class="text-meta text-muted-foreground">{props.queue === 'drafts' ? plural(list.data()?.total ?? 0, 'draft') : plural(list.data()?.total ?? 0, 'outgoing message')}</Text>
          <TextField value={filter()} change={filter.set} icon={icon.search} placeholder={props.queue === 'drafts' ? 'Filter drafts' : 'Filter Outbox'} />
        </View>
        {rows().length ? <Scroll class="flex-1 pt-2">
          {rows().map(d => <View role="button" focusable testID={'queue-row-' + (d.kind === 'message' ? 'mail-' + d.messageId : d.draftId)}
            accessibilityLabel={d.subject || '(No subject)'}
            accessibilityState={{ selected: d.kind !== 'message' && selectedId() === d.draftId }}
            onPress={() => choose(d)}
            class={lookClass(focusRing + ' ' + ('gap-0.5 mx-2 mb-1 px-3 py-2.5 rounded-row border hover:bg-hover ' + (d.kind !== 'message' && selectedId() === d.draftId ? 'bg-selected border-selected-ring' : 'border-transparent')))}>
            <View class="flex-row items-center gap-2">
              <Text class="flex-1 truncate text-body font-medium text-foreground-strong">{d.recipients || 'No recipients'}</Text>
              {d.kind === 'outbox' ? <Badge label={stateLabels[d.state as Schemas['DraftState']]?.label ?? d.state} tone={stateLabels[d.state as Schemas['DraftState']]?.tone ?? 'neutral'} /> : null}
              {d.kind === 'message' ? <Badge label="On server" tone="neutral" /> : null}
              {d.date ? <Text class="text-meta text-muted-foreground">{mailListDate(d.date, now())}</Text> : null}
            </View>
            <Text class="text-body text-foreground truncate">{d.subject || '(No subject)'}</Text>
            {d.kind === 'outbox' && d.error ? <Text class="text-meta text-c-red truncate">{d.error}</Text> : null}
          </View>)}
          {next() !== null ? <View class="items-center py-2"><Button label="Show more" variant="ghost" tone="neutral" size="sm" testID="queue-more" loading={loadingMore()} press={() => void loadMore()} /></View> : null}
        </Scroll>
          : list.error() && !list.data() ? <EmptyState icon={alertIcon} title={`Could not load ${title().toLowerCase()}`} description={errorMessage(list.error())}
              action={<Button label="Retry" variant="soft" press={() => void list.refetch()} />} />
            : <EmptyState icon={props.queue === 'drafts' ? pen : sendIcon} title={list.loading() ? 'Loading…' : props.queue === 'drafts' ? 'No drafts' : 'Outbox is empty'}
                description={props.queue === 'drafts' ? 'Messages you start writing are saved here.' : 'Queued messages stay here until submitted. Uncertain delivery stays visible for review.'} />}
      </View>
    </Pane> : null}
    {showDetail() ? <Pane region="Message" onFocusIn={() => paneFocus.focusedPane.set('reader')} class="flex-1 min-w-0">
      {detail.data() ? <View class="flex-1">
        <View class="flex-row items-center gap-2 h-14 px-3 border-b border-border">
          {isPhone() ? <Button icon={icon.back} variant="ghost" tone="neutral" accessibilityLabel="Back" press={() => selectedId.set(null)} /> : null}
          {detail.data()!.state === 'draft' ? <Button ref={r => { detailStop = r }} label="Edit draft" icon={pen} variant="soft" testID="queue-edit"
            press={() => { void composer.edit(detail.data()!.id) }} /> : null}
          {detail.data()!.state === 'queued' ? <Button ref={r => { detailStop = r }} label="Cancel sending" variant="soft" tone="warning" loading={cancel.pending()}
            press={() => void cancel.run(detail.data()!.id).then(() => toasts.notify({ title: 'Sending cancelled', description: 'The message is back in Drafts.' }), error => toasts.notify({ title: 'Could not cancel sending', description: errorMessage(error), tone: 'error' }))} /> : null}
          <Spacer />
          {detail.data()!.state === 'draft' ? <Button icon={trash} variant="ghost" tone="error" accessibilityLabel="Discard draft" loading={remove.pending()}
            press={() => void remove.run(detail.data()!).then(() => { selectedId.set(null); toasts.notify({ title: 'Draft discarded' }) }, error => toasts.notify({ title: 'Could not discard draft', description: errorMessage(error), tone: 'error' }))} /> : null}
        </View>
        <Scroll class="flex-1"><View class="gap-3 px-6 py-5">
          <Text class="text-title text-foreground-strong">{detail.data()!.subject || '(No subject)'}</Text>
          <Text class="text-small text-muted-foreground">{'To: ' + (detail.data()!.to.join(', ') || 'No recipients')}</Text>
          <View class="h-px bg-border" />
          <Text class="text-lead leading-[1.65] text-foreground">{detail.data()!.text || ' '}</Text>
        </View></Scroll>
      </View>
        : detail.error() ? <EmptyState icon={alertIcon} title="Could not load message" description={errorMessage(detail.error())}
            action={<Button label="Retry" variant="soft" press={() => void detail.refetch()} />} />
          : <EmptyState icon={props.queue === 'drafts' ? pen : sendIcon} title={detail.loading() ? 'Loading…' : `Select a ${props.queue === 'drafts' ? 'draft' : 'message'}`} />}
    </Pane> : null}
  </View>
}
