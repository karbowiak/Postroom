// Empty states shared by the Cards Inbox and Classic Mail list views.
import { View } from 'nsh'
import { Text } from '../../ui/text'
import { isInboxRoute } from '../../data/mailboxes'
import { useWorkspace } from '../../state/workspace'
import { Button } from '../../ui/controls'
import { icon } from '../../ui/icons'
import { EmptyState } from '../../ui/layout'
import { Icon } from '../../ui/primitives'
import { tokenColor } from '../../ui/theme'

/** Why a mail list is empty, the reference's MailListEmptyKind. */
export type MailListEmptyKind = 'zero' | 'search' | 'filter' | 'tag' | 'folder' | 'review'

/**
 * What an empty mail list says, the reference's MailListEmpty: no mailbox yet, Inbox zero, no search matches, a
 * filter (with Show all mail), a tag, or an empty folder. The cards Inbox and the classic list share it.
 */
export function MailListEmpty(props: { testID?: string } = {}) {
  const { mail, status, navigatePath } = useWorkspace()
  // No mailbox yet, as the reference's index page says it: the status names none.
  const kind = (): MailListEmptyKind | 'none' => status.data()?.mail.accounts === 0 ? 'none' : mail.searching() ? 'search' : mail.tab() !== 'all' ? 'filter' : mail.mailbox().kind === 'review' ? 'review' : mail.mailbox().tagId ? 'tag'
    : isInboxRoute(mail.mailbox()) ? 'zero' : 'folder'
  const title = () => ({ search: 'No matches found', filter: 'Nothing matches this filter', tag: 'No mail with this tag here', folder: 'This folder is empty', zero: '', none: 'No mailbox connected yet', review: 'Nothing needs review' })[kind()]
  const description = () => kind() === 'search' ? 'Try fewer words or another search mode.'
    : kind() === 'none' ? 'Connect a mailbox to bring in your mail. Postroom indexes it here.'
    : kind() === 'review' ? 'Messages with AI tag suggestions to accept or reject appear here.'
    : kind() === 'folder' ? 'Mail you move or file here appears in this list.' : 'The rest of this folder is one tap away.'
  const iconOf = () => kind() === 'none' ? icon.plug : kind() === 'review' ? icon.sparkles : kind() === 'search' ? icon.searchX : kind() === 'folder' ? icon.inbox : kind() === 'tag' ? icon.tag : icon.list
  return <View testID={props.testID ?? 'cards-empty'} class="flex-1">
    {kind() === 'zero'
      ? <View testID="inbox-zero" class="flex-1 items-center justify-center gap-2 p-8">
        <View class="w-[72px] h-[72px] rounded-full bg-accent-fill items-center justify-center mb-2"><Icon src={icon.check} size={32} color={tokenColor('on-accent')} /></View>
        <Text class="text-title font-semibold text-foreground-strong text-center">You're all caught up</Text>
        <Text class="text-small text-muted-foreground text-center max-w-[300px]">Nothing is waiting in your inbox. New mail appears here as it arrives.</Text>
      </View>
      : <EmptyState icon={iconOf()} title={title()} description={description()}
        action={kind() === 'filter' ? <Button label="Show all mail" icon={icon.list} variant="soft" tone="neutral" press={() => mail.tab.set('all')} />
          : kind() === 'none' ? <Button testID="connect-mailbox" label="Connect mailbox" icon={icon.plus} press={() => navigatePath('/settings/accounts')} /> : undefined} />}
  </View>
}

export const CardsEmpty = MailListEmpty
