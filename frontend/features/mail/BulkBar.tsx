import { signal, View } from 'nsh'
import { Text } from '../../ui/text'
import type { ImageAsset, ViewRef } from 'nsh/types'
import { useWorkspace } from '../../state/workspace'
import { Button, Menu, noteTrigger } from '../../ui/controls'
import { icon } from '../../ui/icons'
import { Icon, Spacer } from '../../ui/primitives'
import { isPhone, tokenColor, focusRing } from '../../ui/theme'
import { mailActionLooks } from './actionLooks'
import { MovePicker } from './MovePicker'
import { selectionStates } from './messageActions'
import { lookClass } from '../../ui/look'
import { tip } from '../../ui/tooltip'

function BulkAction(props: { label: string; icon: ImageAsset; tone: string; press: () => void; testID?: string }) {
  let ref: ViewRef | undefined
  return <View ref={r => { ref = r }} role="button" focusable testID={props.testID} accessibilityLabel={props.label} tooltip={tip(props.label)}
    onPress={() => { noteTrigger(ref); props.press() }}
    class={lookClass(focusRing + ' flex-row items-center gap-1.5 rounded-control hover:bg-hover ' + (isPhone() ? 'w-10 min-h-11 justify-center active:bg-hover' : 'min-h-9 px-2.5'))}>
    <Icon src={props.icon} size={17} color={tokenColor(props.tone)} />
    {isPhone() ? null : <Text class="text-small font-medium text-foreground-strong">{props.label}</Text>}
  </View>
}

/**
 * A phone's selection bar, edge to edge under the top bar: Clear selection and the count, then
 * Archive, Delete, Move and read state, with the rest under More. All of it fits 320pt.
 */
function PhoneBulkBar(props: { moving: () => void }) {
  const { mail } = useWorkspace()
  const ids = () => mail.selected()
  // The bar's read action: Mark as read while any selected message is unread, else Mark as unread.
  // More offers the other one only for a mix of both, and a flag action only where it changes something.
  const states = () => selectionStates(ids().map(id => mail.rowForPlacement(id)))
  const readState = () => states().unread ? 'read' as const : 'unread' as const
  const readLabel = { read: 'Mark as read', unread: 'Mark as unread' }
  const looks = mailActionLooks
  const more = () => [
    ...(ids().length === 1 ? [{ id: 'open', label: 'Read message', icon: looks.open.icon, tone: looks.open.tone }] : []),
    { id: 'junk', label: looks.junk.label, icon: looks.junk.icon, tone: looks.junk.tone },
    ...(states().unread && states().read ? [{ id: 'unread', label: readLabel.unread, icon: looks.unread.icon, tone: looks.unread.tone }] : []),
    ...(states().unflagged ? [{ id: 'flag', label: looks.flag.label, icon: looks.flag.icon, tone: looks.flag.tone }] : []),
    ...(states().flagged ? [{ id: 'unflag', label: looks.unflag.label, icon: looks.unflag.icon, tone: looks.unflag.tone }] : []),
    ...((mail.tags.data() ?? []).length ? [{ id: 'tag', label: 'Tag', icon: looks.tag.icon, tone: looks.tag.tone,
      items: [{ actions: (mail.tags.data() ?? []).map(t => ({ id: 'tag:' + t.id, label: t.name })) }] }] : []),
    { id: 'suggest', label: 'Suggest tags', icon: looks.suggest.icon, tone: looks.suggest.tone },
  ]
  const choose = (id: string) => {
    if (id === 'open') {
      // The reader fills a phone's screen: the selection would sit over it.
      const row = mail.rowForPlacement(ids()[0]!)
      if (row) { mail.selected.set([]); mail.open(row.id, row.placementId) }
    } else if (id.startsWith('tag:')) void mail.tag(Number(id.slice(4)), 'apply', mail.selectedMessageIds())
    else if (id === 'suggest') void mail.suggestTags(mail.selectedMessageIds())
    else void mail.act(id as 'junk' | 'read' | 'unread' | 'flag' | 'unflag', ids())
  }
  return <View testID="bulk-bar" class="flex-row items-center h-12 pl-1 pr-1 border-b border-selected-ring bg-active">
    <Button icon={icon.close} variant="ghost" tone="neutral" accessibilityLabel="Clear selection" press={() => mail.selected.set([])} testID="clear-selection" />
    <Text class="flex-1 min-w-0 truncate text-body font-semibold text-primary px-1">{`${ids().length} selected`}</Text>
    <BulkAction label={looks.archive.label} icon={looks.archive.icon} tone={looks.archive.tone} press={() => void mail.act('archive', ids())} testID="bulk-archive" />
    <BulkAction label="Trash" icon={looks.trash.icon} tone={looks.trash.tone} press={() => void mail.act('trash', ids())} testID="bulk-trash" />
    <BulkAction label={looks.move.label} icon={looks.move.icon} tone={looks.move.tone} press={props.moving} testID="bulk-move" />
    <BulkAction label={readLabel[readState()]} icon={looks[readState()].icon} tone={looks[readState()].tone} press={() => void mail.act(readState(), ids())} testID={'bulk-' + readState()} />
    <Menu label="More actions" title={`${ids().length} selected`} testID="bulk-more" items={more()} select={choose}>
      <View class={lookClass('w-10 min-h-11 items-center justify-center rounded-control active:bg-hover')}><Icon src={icon.ellipsis} size={17} /></View>
    </Menu>
  </View>
}

/**
 * The selection toolbar, the reference's `.mail-toolbar.has-selection`: the count, then the bulk
 * MailActions over every selected message, then Clear selection. A phone gets `PhoneBulkBar`.
 */
export function BulkBar() {
  const { mail } = useWorkspace()
  const ids = () => mail.selected()
  // Move to offers every account's folders: a folder in another account moves the messages there.
  const moving = signal(false)
  const tagItems = () => (mail.tags.data() ?? []).map(t => ({ id: String(t.id), label: t.name }))
  return <>{isPhone() ? <><PhoneBulkBar moving={() => moving.set(true)} /><MovePicker open={moving()} close={() => moving.set(false)} ids={ids()} /></> : <View testID="bulk-bar" class={lookClass("flex-row items-center gap-1 h-12 px-2 rounded-card border border-selected-ring bg-active")}>
    <Text class="text-body font-semibold text-primary px-2">{`${ids().length} selected`}</Text>
    {ids().length === 1 ? <Button label="Read message" variant="ghost" tone="neutral" press={() => {
      const row = mail.rowForPlacement(ids()[0]!)
      if (row) mail.open(row.id, row.placementId)
    }} /> : null}
    <View class="w-px h-6 bg-border mx-1" />
    <BulkAction label={mailActionLooks.archive.label} icon={mailActionLooks.archive.icon} tone={mailActionLooks.archive.tone} press={() => void mail.act('archive', ids())} testID="bulk-archive" />
    <BulkAction label="Trash" icon={mailActionLooks.trash.icon} tone={mailActionLooks.trash.tone} press={() => void mail.act('trash', ids())} testID="bulk-trash" />
    <BulkAction label={mailActionLooks.junk.label} icon={mailActionLooks.junk.icon} tone={mailActionLooks.junk.tone} press={() => void mail.act('junk', ids())} />
    <BulkAction label={mailActionLooks.move.label} icon={mailActionLooks.move.icon} tone={mailActionLooks.move.tone} press={() => moving.set(true)} testID="bulk-move" />
    <BulkAction label={mailActionLooks.read.label} icon={mailActionLooks.read.icon} tone={mailActionLooks.read.tone} press={() => void mail.act('read', ids())} testID="bulk-read" />
    <BulkAction label={mailActionLooks.unread.label} icon={mailActionLooks.unread.icon} tone={mailActionLooks.unread.tone} press={() => void mail.act('unread', ids())} testID="bulk-unread" />
    {isPhone() ? null : <>
      <Menu label="Tag" items={tagItems()} select={id => void mail.tag(Number(id), 'apply', mail.selectedMessageIds())}>
        <View class={lookClass("flex-row items-center gap-1.5 min-h-9 px-2.5 rounded-control hover:bg-hover")}><Icon src={mailActionLooks.tag.icon} size={17} color={tokenColor(mailActionLooks.tag.tone)} />
          <Text class="text-small font-medium text-foreground-strong">Tag</Text></View>
      </Menu>
      <BulkAction label={mailActionLooks.flag.label} icon={mailActionLooks.flag.icon} tone={mailActionLooks.flag.tone} press={() => void mail.act('flag', ids())} />
      <BulkAction label={mailActionLooks.unflag.label} icon={mailActionLooks.unflag.icon} tone={mailActionLooks.unflag.tone} press={() => void mail.act('unflag', ids())} />
      <BulkAction label="Suggest tags" icon={mailActionLooks.suggest.icon} tone={mailActionLooks.suggest.tone} press={() => void mail.suggestTags(mail.selectedMessageIds())} testID="bulk-suggest-tags" />
    </>}
    <Spacer />
    <Button label={isPhone() ? undefined : 'Clear selection'} icon={icon.close} variant="ghost" tone="neutral" accessibilityLabel="Clear selection" press={() => mail.selected.set([])} testID="clear-selection" />
    <MovePicker open={moving()} close={() => moving.set(false)} ids={ids()} />
  </View>}</>
}
