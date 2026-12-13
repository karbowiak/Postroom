// The Move to dialog, the reference's move popover: "Find a folder" over every account's folders,
// grouped by account. Moving to another account's folder sends that account as the destination
// (MailActionRequest.mailAccountId), as the reference's bulk move does.
import { Scroll, signal, View } from 'nsh'
import { Text } from '../../ui/text'
import searchIcon from '../../assets/icons/search.svg'
import { useWorkspace } from '../../state/workspace'
import { TextField } from '../../ui/controls'
import { Modal } from '../../ui/Modal'
import { mailboxIcon, mailboxTone } from '../../ui/icons'
import { Icon } from '../../ui/primitives'
import { tokenColor, focusRing } from '../../ui/theme'
import { mailRoleLabels } from '../../data/mail'
import type { MailCollection } from '../../data/mail'
import { lookClass } from '../../ui/look'

export interface MoveGroup {
  mailAccountId: number
  label: string
  folders: { path: string; label: string; role: string | null }[]
}

/** Each account's selectable folders matching `term`, leaving out the one the messages are in. */
export function moveGroups(
  folders: { accountId: number; path: string; role?: string | null; selectable: boolean }[],
  accounts: { id: number; label: string }[], term: string, from?: { mailAccountId: number; folder: string },
): MoveGroup[] {
  const needle = term.trim().toLowerCase()
  return accounts.map(account => ({
    mailAccountId: account.id, label: account.label,
    folders: folders
      .filter(f => f.accountId === account.id && f.selectable && !(from && from.mailAccountId === account.id && from.folder === f.path))
      .map(f => ({ path: f.path, role: f.role ?? null,
        label: f.path.toUpperCase() === 'INBOX' ? 'Inbox' : f.role && f.role in mailRoleLabels ? mailRoleLabels[f.role as MailCollection] : f.path }))
      .filter(f => !needle || f.label.toLowerCase().includes(needle) || f.path.toLowerCase().includes(needle)),
  })).filter(group => group.folders.length)
}

export function MovePicker(props: { open: boolean; close: () => void; ids: number[]; from?: { mailAccountId: number; folder: string } }) {
  const { mail } = useWorkspace()
  const term = signal('')
  const groups = () => moveGroups(mail.folders.data() ?? [], mail.accounts.data() ?? [], term(), props.from)
  const several = () => (mail.accounts.data() ?? []).length > 1
  function move(mailAccountId: number, folder: string) {
    const ids = props.ids
    props.close()
    term.set('')
    void mail.act('move', ids, { folder, mailAccountId })
  }
  const iconOf = (role: string | null, path: string) => path.toUpperCase() === 'INBOX' ? 'inbox' : role && role in mailboxIcon ? role as keyof typeof mailboxIcon : 'folder'
  return <Modal open={props.open} close={() => { term.set(''); props.close() }} testID="move-picker" width={420}
    title={props.ids.length > 1 ? `Move ${props.ids.length} messages` : 'Move message'}>
    <TextField value={term()} change={term.set} placeholder="Find a folder" icon={searchIcon} testID="move-search" />
    <Scroll class="max-h-[360px]">
      <View class="gap-3">
        {groups().length ? groups().map(group => <View class="gap-0.5">
          {several() ? <Text class="px-2 pb-1 text-meta font-semibold uppercase tracking-[0.04em] text-muted-foreground">{group.label}</Text> : null}
          {group.folders.map(folder => <View role="button" focusable testID={`move-to-${group.mailAccountId}:${folder.path}`}
            accessibilityLabel={several() ? `${folder.label}, ${group.label}` : folder.label} onPress={() => move(group.mailAccountId, folder.path)}
            class={lookClass(focusRing + ' flex-row items-center gap-2.5 min-h-9 px-2 rounded-control hover:bg-hover ')}>
            <Icon src={mailboxIcon[iconOf(folder.role, folder.path)]} size={16} color={tokenColor(mailboxTone[iconOf(folder.role, folder.path)])} />
            <Text class="flex-1 truncate text-body text-foreground-strong">{folder.label}</Text>
          </View>)}
        </View>) : <Text class="px-2 py-4 text-small text-muted-foreground">No folder matches.</Text>}
      </View>
    </Scroll>
  </Modal>
}
