import { View } from 'nsh'
import { Text } from '../../../ui/text'
import type { GroupedMessage } from '../../../data/mailCards'
import { cardTime, mailPreview } from '../../../data/mailCards'
import { mailHeaderDate, mailSender } from '../../../data/mail'
import { useWorkspace } from '../../../state/workspace'
import { icon } from '../../../ui/icons'
import { Avatar, Icon, TagPill } from '../../../ui/primitives'
import { isPhone, tokenColor, focusRing } from '../../../ui/theme'
import { SwipeRow, swipeAccessibilityActions, swipeActionNamed } from '../swipe'
import { mailRowDescription } from '../a11y'
import type { ViewRef } from 'nsh/types'
import { MoreTags, UnreadDot } from './parts'
import { SelectCircle } from '../rowSelect'
import { useMailRow } from '../useMailRow'
import { CardHighlights } from './Highlight'
import { rowHighlights } from '../../../data/mailHighlight'
import { inboxPath } from '../../../data/mailboxes'
import { compact, lookClass } from '../../../ui/look'
import { tip } from '../../../ui/tooltip'

/**
 * One message in the cards inbox, the reference's InboxMessageRow: avatar, sender, tags, time,
 * subject and one preview line. Inside an open bundle (`member`) it has no avatar and leaves out
 * the bundle's own tag. Highlights (events, attachments, parcels) sit under the preview. Pressing it
 * opens the message in the reader, ⌘ or Ctrl-click toggles it and Shift-click selects a range; the
 * avatar selects it.
 */
export function MessageCard(props: { message: () => GroupedMessage; member?: boolean; bundleTagId?: number }) {
  const { mail } = useWorkspace()
  const m = () => props.message()
  const sender = () => mailSender(m().sender, m().senderName)
  const current = () => mail.focusPlacementId() !== null ? mail.focusPlacementId() === m().placementId : mail.readerId() === m().id
  const selecting = () => mail.hasSelection()
  const tags = () => m().tags.filter(tag => tag.id !== props.bundleTagId)
  const hidden = () => m().tagCount - m().tags.length
  const accounts = () => mail.accounts.data() ?? []
  /** The unified Inbox of several accounts names each card's account, as the classic rows do. */
  const account = () => !mail.mailbox().mailAccountId && accounts().length > 1 ? accounts().find(a => a.id === m().accountId)?.label : undefined
  const subject = () => m().subject || '(No subject)'
  let card: ViewRef | undefined
  // Cards show the Inbox only; the account's own Inbox decides Junk or Not junk in the menu.
  const { hovered, selected, showSelect, touch, press, longPress, dragSource, Wrap } = useMailRow({
    id: () => m().id, placementId: () => m().placementId, subject, sender: () => sender().name, unread: () => m().unread,
    starred: () => m().starred, mailAccountId: () => m().accountId,
    folder: () => inboxPath(mail.folders.data() ?? [], m().accountId),
    active: current, ref: () => card,
  })
  // On a phone a swipe archives, trashes, marks read or junks the card (SwipeRow).
  return <Wrap><SwipeRow id={() => m().placementId} rowKey={() => m().placementId} unread={() => m().unread} act={(kind, id) => void mail.act(kind, [id])} touch={touch} class={lookClass(props.member ? 'rounded-row' : 'rounded-card')}>
    <View ref={r => card = r} role="button" focusable testID={'message-' + m().id} accessibilityLabel={`${sender().name}, ${subject()}`}
    accessibilityDescription={mailRowDescription({
      unread: m().unread, starred: m().starred, attachments: m().hasAttachments, when: cardTime(m().date),
      tags: [...tags().map(tag => tag.name), ...(hidden() > 0 ? [hidden() === 1 ? '1 more tag' : `${hidden()} more tags`] : [])], account: account(),
    })}
    accessibilityActions={swipeAccessibilityActions(m().unread)}
    onAccessibilityAction={event => { const kind = swipeActionNamed(event.actionName); if (kind) void mail.act(kind, [m().placementId]) }}
    accessibilityState={{ selected: current() || selected() }} onPress={press}
    onLongPress={isPhone() ? longPress : undefined}
    onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}
    {...dragSource}
    class={lookClass(focusRing + ' ' + ('flex-row items-start gap-2 border '
      + (props.member ? 'rounded-row pl-1.5 pr-2.5 ' + (compact() ? 'py-1.5 ' : 'py-2.5 ') : 'rounded-card ' + (compact() ? 'px-3 py-2 ' : 'p-3 '))
      + (current() || selected() ? 'bg-selected border-selected-ring' : 'border-transparent hover:bg-hover')))}>
    {props.member
      ? <View class="w-5 items-center pt-0.5">
          {selecting() ? <SelectCircle id={m().id} placementId={m().placementId} size={20} label={`Select ${subject()}`} touch={touch} />
            : m().unread ? <View class="pt-1.5"><UnreadDot /></View> : null}
        </View>
      : <View class="w-8 h-8 mt-0.5">
          {/* With a pointer over the card its avatar turns into the selection circle, as in the reference. */}
          {showSelect() ? <SelectCircle id={m().id} placementId={m().placementId} label={`Select ${subject()}`} touch={touch} /> : <>
            <View role="checkbox" focusable accessibilityLabel={`Select ${subject()}`} accessibilityState={{ checked: selected() }} testID={'select-' + m().id}
              tooltip={tip('Select')} onPress={touch.press(() => mail.toggleSelected(m().placementId))} class={lookClass(focusRing + ' rounded-row')}>
              <Avatar name={sender().name} size={32} />
            </View>
            {m().unread ? <View class="absolute -top-0.5 -left-0.5"><UnreadDot onAvatar /></View> : null}
          </>}
        </View>}
    <View class={'flex-1 min-w-0 ' + (compact() ? 'gap-0.5' : 'gap-1')}>
      <View class="flex-row items-center gap-2 min-h-5">
        <Text class={'flex-1 min-w-0 truncate text-body text-foreground-strong ' + (m().unread ? 'font-semibold' : 'font-medium')}>{sender().name}</Text>
        <View class="shrink flex-row items-center gap-1.5 min-w-0 max-w-[60%]">
          {tags().length || hidden() > 0 ? <View class="shrink flex-row items-center gap-1 min-w-0 overflow-hidden">
            {tags().map(tag => <TagPill tag={tag} card />)}
            {hidden() > 0 ? <MoreTags count={hidden()} /> : null}
          </View> : null}
          {m().starred ? <Icon src={icon.flag} size={12} color={tokenColor('c-yellow')} /> : null}
          {m().hasAttachments ? <Icon src={icon.clip} size={12} /> : null}
          <Text accessibilityLabel={mailHeaderDate(m().date)} class="shrink-0 text-meta text-muted-foreground tabular-nums">{cardTime(m().date)}</Text>
        </View>
      </View>
      <Text class="truncate text-small text-foreground-strong">{subject()}</Text>
      <Text class="truncate text-meta text-muted-foreground">
        {account() ? <Text class="font-semibold text-foreground">{account() + ' · '}</Text> : null}{mailPreview(m().snippet) || 'No preview available'}
      </Text>
      <CardHighlights messageId={() => m().id} highlights={() => rowHighlights(m())} open={() => mail.open(m().id, m().placementId)} />
    </View>
  </View></SwipeRow></Wrap>
}
