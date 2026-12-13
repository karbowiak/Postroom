import { computed, effect, List, signal, untracked, View } from 'nsh'
import { Text } from '../../../ui/text'
import { useListMemory } from '../../../state/scroll'
import { usePullRefresh } from '../../../state/mailNav'
import { mailRoutePath } from '../../../data/routes'
import type { ListRef } from 'nsh'
import type { CardItem, GroupedMessage, InboxBundle, InboxDay } from '../../../data/mailCards'
import { dayCount, inboxDayDate, inboxDayLabel } from '../../../data/mailCards'
import { useWorkspace } from '../../../state/workspace'
import { Button } from '../../../ui/controls'
import { EmptyState } from '../../../ui/layout'
import { Icon } from '../../../ui/primitives'
import { elevation, isPhone } from '../../../ui/theme'
import checkCheck from '../../../assets/icons/check-check.svg'
import { icon } from '../../../ui/icons'
import { MailListEmpty } from '../MailListEmpty'
import { BundleCard } from './BundleCard'
import { MessageCard } from './MessageCard'
import { TriageDialog } from './TriageDialog'
import { errorMessage } from '../../../api/errors'
import { compact, lookClass } from '../../../ui/look'

/** A day's sticky header: the label, its counts and Mark all done. */
function DayHeader(props: { day: () => InboxDay; wide: () => boolean }) {
  const { cards, now } = useWorkspace()
  const label = () => inboxDayLabel(props.day().day, now())
  return <View testID={'day-' + props.day().day} class={'flex-row items-center gap-2 px-2 pt-1.5 pb-1 bg-background ' + (compact() ? 'min-h-8' : 'min-h-10')}>
    <Text role="header" accessibilityLevel={3} accessibilityLabel={inboxDayDate(props.day().day)} class="text-meta font-semibold uppercase tracking-[0.04em] text-muted-foreground">{label()}</Text>
    <Text class="flex-1 min-w-0 truncate text-meta text-muted-foreground tabular-nums">{dayCount(props.day())}</Text>
    {props.day().total > 1 ? <Button testID={'mark-done-' + props.day().day} icon={checkCheck} label={props.wide() ? 'Mark all done' : undefined}
      accessibilityLabel={`Mark all done for ${label()}`} variant="ghost" tone="primary" size="sm"
      press={() => void cards.triage.markDay(props.day())} /> : null}
  </View>
}

/**
 * One list entry. Cells are recycled, so the entry is read through `item()`; only a change of kind
 * rebuilds the cell's content.
 */
function CardRow(props: { item: () => CardItem; first: () => boolean; wide: () => boolean }) {
  const kind = computed(() => props.item().kind)
  // A recycled cell can see an item of another kind before its content is rebuilt for it: these keep
  // the last entry of their own kind until then.
  let lastMessage: GroupedMessage | undefined
  let lastBundle: InboxBundle | undefined
  const message = computed(() => { const item = props.item(); if (item.kind === 'message') lastMessage = item.message; return lastMessage! })
  const bundle = computed(() => { const item = props.item(); if (item.kind === 'bundle') lastBundle = item.bundle; return lastBundle! })
  const day = () => props.item().day
  return <View class={kind() === 'day' ? (props.first() ? '' : compact() ? 'pt-1.5' : 'pt-2.5') : compact() ? 'pb-1' : 'pb-1.5'}>
    {kind() === 'day' ? <DayHeader day={day} wide={props.wide} />
      : kind() === 'bundle' ? <View class={lookClass('rounded-card bg-card border border-border overflow-hidden ' + elevation.raised() + ' ' + elevation.lift())}>
        <BundleCard bundle={bundle} day={day} />
      </View>
        : <View class={lookClass('rounded-card bg-card border border-border overflow-hidden ' + elevation.raised() + ' ' + elevation.lift())}>
          <MessageCard message={message} />
        </View>}
  </View>
}

/** Placeholder cards while the first page loads, the reference's RowSkeleton card. */
function CardsSkeleton() {
  return <View testID="cards-loading" accessibilityLabel="Loading mail" accessibilityState={{ busy: true }} accessibilityLiveRegion="polite" class="gap-1.5 px-2.5 pt-2">
    <View class="h-10 justify-center px-2"><View class={lookClass("h-2.5 w-24 rounded-full bg-muted animate-pulse motion-reduce:animate-none")} /></View>
    {Array.from({ length: 5 }, () => <View class={lookClass("flex-row gap-2 rounded-card bg-card border border-border p-3 animate-pulse motion-reduce:animate-none")}>
      <View class={lookClass("w-8 h-8 rounded-row bg-muted")} />
      <View class="flex-1 gap-2 pt-1">
        <View class="h-3 rounded-full bg-muted" style={{ width: '45%' }} />
        <View class="h-2.5 rounded-full bg-muted" style={{ width: '80%' }} />
        <View class="h-2.5 rounded-full bg-muted" style={{ width: '65%' }} />
      </View>
    </View>)}
  </View>
}

export { CardsEmpty } from '../MailListEmpty'

/**
 * The cards Inbox body, the reference's InboxCardList: it replaces the classic rows inside the
 * message list pane, under the shared header and tabs, while the reader stays beside it. Days,
 * bundles and cards are one virtualized list with sticky day headers; older pages load near the end.
 */
export function CardsInbox() {
  const { mail, cards, scroll } = useWorkspace()
  let list: ListRef | undefined
  // The list comes back where it was for each mailbox and tab (Back, the phone's back arrow, another page).
  const memory = useListMemory(scroll, () => 'cards:' + mailRoutePath(mail.mailbox()) + ':' + mail.tab(), () => cards.items().length > 0)
  const pull = usePullRefresh()
  let viewable = new Set<string>()
  const width = signal(0)
  // The reference drops the Mark all done label in a list narrower than 480pt.
  const wide = () => width() >= 480
  const state = computed(() => cards.first.loading() ? 'loading' : cards.first.error() && !cards.first.data() ? 'error' : 'list')
  const stickies = computed(() => cards.items().flatMap((item, index) => item.kind === 'day' ? [index] : []))

  // Keeps the open card in view when the keyboard moves it.
  effect(() => {
    const id = mail.readerId()
    const pid = mail.focusPlacementId()
    untracked(() => {
      if (id === null) return
      const index = cards.items().findIndex(item => item.kind === 'message' && (pid !== null ? item.message.placementId === pid : item.message.id === id))
      if (index < 0) return
      const target = cards.items()[index]!
      if (viewable.has(target.key)) return
      list?.scrollToIndex({ index, viewPosition: 0.5 })
    })
  })

  return <View testID="cards-inbox" class="flex-1 min-h-0" onLayout={event => width.set(event.bounds.size.width)}>
    {state() === 'loading' ? <CardsSkeleton />
      : state() === 'error' ? <EmptyState title="Could not load mail" description={errorMessage(cards.first.error())} />
        : <List testID="cards-list" ref={ref => { list = ref; memory.ref(ref) }} each={cards.items()} keyExtractor={item => item.key} estimatedItemSize={104}
          // On a phone the last card scrolls up clear of the compose button (ComposeFab), past the footer.
          stickyHeaderIndices={stickies()} class="flex-1" contentClass={'px-2.5 ' + (isPhone() ? 'pb-10' : 'pb-2.5')} empty={<MailListEmpty />}
          viewabilityConfig={{ itemVisibleThreshold: 1 }} onViewableItemsChange={info => viewable = new Set(info.viewableItems.map(token => token.key))}
          refreshing={pull.refreshing()} onRefresh={pull.onRefresh}
          onLoadMore={() => void cards.loadMore()} onScroll={memory.onScroll}
          footer={<View class="items-center justify-center h-10">
            {cards.loadingMore() ? <View testID="cards-loading-more" accessibilityLiveRegion="polite" accessibilityState={{ busy: true }} class="flex-row items-center gap-2">
              <Icon src={icon.loader} size={14} /><Text class="text-meta text-muted-foreground">Loading older mail…</Text>
            </View> : null}
          </View>}>
          {(item, index) => <CardRow item={item} first={() => index() === 0} wide={wide} />}
        </List>}
    <TriageDialog />
  </View>
}
