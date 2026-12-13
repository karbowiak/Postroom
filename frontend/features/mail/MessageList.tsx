import { cleanup, computed, effect, List, View } from 'nsh'
import { Text } from '../../ui/text'
import { useListMemory } from '../../state/scroll'
import { usePullRefresh } from '../../state/mailNav'
import { mailRoutePath } from '../../data/routes'
import type { ListRef } from 'nsh'
import { fileAttachments, isStarred, isUnread, mailListDate, messageSender } from '../../data/mail'
import type { MailSummary } from '../../data/mail'
import { useWorkspace } from '../../state/workspace'
import { icon } from '../../ui/icons'
import { Dot, Icon, Pane, TagPill } from '../../ui/primitives'
import { EmptyState, Skeleton } from '../../ui/layout'
import { isPhone, tokenColor, focusRing } from '../../ui/theme'
import { ListHeader } from './ListHeader'
import { CardsInbox } from './cards/CardsInbox'
import { MailListEmpty } from './MailListEmpty'
import { SwipeRow, swipeAccessibilityActions, swipeActionNamed } from './swipe'
import { mailRowDescription } from './a11y'
import { SelectCircle } from './rowSelect'
import { useMailRow } from './useMailRow'
import type { ViewRef } from 'nsh/types'
import { errorMessage } from '../../api/errors'
import { compact, lookClass } from '../../ui/look'

/** One list row, the reference's classic MailList row: unread dot, party, tags, date, subject, preview. */
function MessageRow(props: { mail: () => MailSummary }) {
  const { mail: state, now } = useWorkspace()
  const mail = () => props.mail()
  const active = () => state.focusPlacementId() !== null ? mail().placementId === state.focusPlacementId() : mail().id === state.focusId()
  const unread = () => isUnread(mail())
  const account = () => state.accounts.data()?.find(a => a.id === mail().accountId)?.label
  const tags = () => mail().tags.filter(t => t.state !== 'rejected')
  const subject = () => mail().subject || '(No subject)'
  const sender = () => messageSender(mail()).name
  let row: ViewRef | undefined
  const { hovered, selected, showSelect, touch, press, longPress, dragSource, Wrap } = useMailRow({
    id: () => mail().id, placementId: () => mail().placementId, subject, sender, unread, starred: () => isStarred(mail()),
    mailAccountId: () => mail().accountId, folder: () => mail().folder, active, ref: () => row,
  })
  // On a phone a swipe archives, trashes, marks read or junks the row (SwipeRow); the clip carries the row's margins.
  // A screen reader hears "Sender, Subject", then the row's state, time and tags, and gets the swipe's actions.
  return <Wrap><SwipeRow id={() => mail().placementId} rowKey={() => mail().placementId} unread={() => isUnread(mail())} act={(kind, id) => void state.act(kind, [id])} touch={touch} class={lookClass('mx-2 rounded-row ' + (compact() ? 'mb-0.5' : 'mb-1'))}>
    <View ref={r => row = r} role="button" focusable testID={'message-' + mail().id} accessibilityLabel={`${sender()}, ${subject()}`}
    accessibilityDescription={mailRowDescription({
      unread: unread(), starred: isStarred(mail()), attachments: fileAttachments(mail().attachments).length > 0,
      when: mailListDate(mail().sentAt, now()), tags: tags().map(tag => tag.name), account: account(),
    })}
    accessibilityActions={swipeAccessibilityActions(unread(), state.mailbox().collection === 'junk' || state.folders.data()?.find(f => f.accountId === mail().accountId && f.path === mail().folder)?.role === 'junk')}
    onAccessibilityAction={event => { const kind = swipeActionNamed(event.actionName); if (kind) void state.act(kind, [mail().placementId]) }}
    accessibilityState={{ selected: active() || selected() }}
    onPress={press}
    onLongPress={isPhone() ? longPress : undefined}
    onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}
    {...dragSource}
    class={lookClass(focusRing + ' ' + ('flex-row gap-2.5 px-3 rounded-row border hover:bg-hover ' + (compact() ? 'py-1.5 ' : 'py-2.5 ')
      + (active() || selected() ? 'bg-selected border-selected-ring' : 'border-transparent')))}>
    {/* With a pointer over the row the unread dot turns into the selection circle, as the cards' avatars do. */}
    {showSelect() ? <SelectCircle id={mail().id} placementId={mail().placementId} label={`Select ${subject()}`} size={20} mark={16} class="mt-0.5" touch={touch} />
      : <View class="w-5 pt-1.5 items-center">{unread() ? <Dot /> : null}</View>}
    <View class="flex-1 min-w-0 gap-0.5">
      <View class="flex-row items-center gap-1.5">
        <Text class={'flex-1 truncate text-body text-foreground-strong ' + (unread() ? 'font-bold' : 'font-medium')}>{sender()}</Text>
        {tags().slice(0, 2).map(tag => <TagPill tag={tag} compact />)}
        {tags().length > 2 ? <Text accessibilityLabel={tags().length - 2 === 1 ? '1 more tag' : `${tags().length - 2} more tags`} class="text-meta text-muted-foreground">{'+' + (tags().length - 2)}</Text> : null}
        {isStarred(mail()) ? <Icon src={icon.flag} size={12} color={tokenColor('c-yellow')} /> : null}
        {fileAttachments(mail().attachments).length ? <Icon src={icon.clip} size={13} /> : null}
        <Text class="text-meta text-muted-foreground tabular-nums">{mailListDate(mail().sentAt, now())}</Text>
      </View>
      <Text class="text-body text-foreground truncate">{subject()}</Text>
      <Text class={'text-small text-muted-foreground ' + (compact() ? 'line-clamp-1' : 'line-clamp-2')}>
        {account() ? <Text class="font-semibold text-foreground">{account() + ' · '}</Text> : null}{mail().snippet}
      </Text>
    </View>
  </View></SwipeRow></Wrap>
}

/**
 * The mailbox list. `List` virtualizes it: only rows near the viewport exist, so large mailboxes
 * stay cheap. Rows are recycled, so a row reads its message through an accessor.
 */
export function MessageList() {
  const { mail, cards, panes, paneFocus, scroll } = useWorkspace()
  let list: ListRef | undefined
  // The list comes back where it was for each mailbox and tab (Back, the phone's back arrow, another page).
  const memory = useListMemory(scroll, () => 'classic:' + mailRoutePath(mail.mailbox()) + ':' + mail.tab(), () => mail.visible().length > 0)
  const pull = usePullRefresh()
  let viewable = new Set<string>()
  let focusedWasVisible = false
  let lastIndex = 0
  let lastFocus: number | null = null

  // Keeps the focused row in view when the keyboard moves it.
  effect(() => {
    const id = mail.focusId()
    const pid = mail.focusPlacementId()
    const index = pid !== null ? mail.visible().findIndex(m => m.placementId === pid) : mail.visible().findIndex(m => m.id === id)
    const row = index >= 0 ? mail.visible()[index] : undefined
    const key = row ? String(row.placementId) : String(id)
    // Only a newly focused row is brought into view: a refresh must not pull back a reader who scrolled away.
    if (index >= 0 && id !== lastFocus && !viewable.has(key)) {
      // Moving down aligns the row's end with the list's, 8pt short: the web host aligns a few points
      // past the edge otherwise, and the gap matches the rows' spacing.
      const down = index > lastIndex
      list?.scrollToIndex({ index, viewPosition: down ? 1 : 0, viewOffset: down ? -8 : 0 })
    }
    // A refresh with the same message open (a write reloads the pages) can re-measure the rows and
    // shift them; once that settles, a focused row that was on screen and moved off comes back.
    else if (index >= 0 && id === lastFocus && focusedWasVisible) {
      const timer = setTimeout(() => { if (!viewable.has(key)) list?.scrollToIndex({ index, viewPosition: 0.5 }) }, 150)
      cleanup(() => clearTimeout(timer))
    }
    lastFocus = id
    lastIndex = Math.max(index, 0)
  })

  const page = () => mail.list.data()
  const state = computed(() => cards.active() ? 'cards' : mail.list.loading() ? 'loading' : mail.list.error() && !page() ? 'error' : 'list')
  return <Pane testID="message-list-pane" region="Messages" onFocusIn={() => paneFocus.focusedPane.set('list')} class={isPhone() ? 'flex-1 min-w-0' : 'shrink-0'}>
    <View style={{ width: isPhone() ? undefined : panes.list() }} class="flex-1 min-w-0">
      <ListHeader />
      {state() === 'cards' ? <CardsInbox /> : state() === 'loading' ? <Skeleton />
        : state() === 'error' ? <EmptyState title="Could not load mail" description={errorMessage(mail.list.error())} />
          : <List testID="message-list" ref={ref => { list = ref; memory.ref(ref) }} each={mail.visible()} keyExtractor={m => String(m.placementId)} estimatedItemSize={109}
            // On a phone the last row scrolls up clear of the compose button (ComposeFab).
            class="flex-1" contentClass={isPhone() ? 'pt-2 pb-20' : 'pt-2'} viewabilityConfig={{ itemVisibleThreshold: 1 }} empty={<MailListEmpty testID="list-empty" />}
            onViewableItemsChange={info => {
              viewable = new Set(info.viewableItems.map(token => token.key))
              const focus = mail.focusId()
              const pid = mail.focusPlacementId()
              const key = pid !== null ? String(pid) : String(mail.visible().find(m => m.id === focus)?.placementId ?? focus)
              focusedWasVisible = focus !== null && viewable.has(key)
            }}
            refreshing={pull.refreshing()} onRefresh={pull.onRefresh}
            onLoadMore={() => void mail.loadMore()} onScroll={memory.onScroll}>
            {item => <MessageRow mail={item} />}
          </List>}
    </View>
  </Pane>
}
