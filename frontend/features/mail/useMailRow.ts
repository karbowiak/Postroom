// Shared row interaction wiring for Classic MessageRow and Cards MessageCard.
import { computed, effect, signal, untracked } from 'nsh'
import type { ViewRef } from 'nsh/types'
import { useWorkspace } from '../../state/workspace'
import { isPhone } from '../../ui/theme'
import { useMailDragSource } from './dragSource'
import { useMessageActions } from './messageActions'
import { useRowPress } from './rowSelect'
import { rowTouch } from './swipe'

export function useMailRow(options: {
  id: () => number
  placementId: () => number
  subject: () => string
  sender: () => string
  unread: () => boolean
  starred: () => boolean
  mailAccountId: () => number
  folder: () => string | undefined
  active: () => boolean
  ref: () => ViewRef | undefined
}) {
  const { mail, paneFocus } = useWorkspace()
  const hovered = signal(false)
  const selected = () => mail.selected().includes(options.placementId())
  const showSelect = computed(() => mail.hasSelection() || (hovered() && !isPhone()))
  // A recycled row starts unhovered for its new message.
  effect(() => { options.placementId(); untracked(() => hovered.set(false)) })
  // The row's SwipeRow follows its touches, so a swipe neither opens nor selects it.
  const touch = rowTouch()
  const press = touch.press(useRowPress(options.id, options.placementId))
  /** A phone's long press selects the row. */
  const longPress = touch.longPress(() => mail.toggleSelected(options.placementId()))
  const dragSource = useMailDragSource(() => ({ id: options.placementId(), subject: options.subject() }))
  paneFocus.paneStop('list', options.ref, options.active)
  const { Wrap } = useMessageActions()(() => ({
    id: options.id(),
    placementId: options.placementId(),
    subject: options.subject(),
    sender: options.sender(),
    unread: options.unread(),
    starred: options.starred(),
    mailAccountId: options.mailAccountId(),
    folder: options.folder(),
  }))
  return { hovered, selected, showSelect, touch, press, longPress, dragSource, Wrap }
}
