// Makes a message row draggable onto a mailbox on the desktops (state/drag.ts). A press that
// moves a few points becomes a drag; one that does not stays a press.
import type { GestureResponderEvent, ResponderGestureState } from 'nsh'
import { useWorkspace } from '../../state/workspace'
import { isPhone } from '../../ui/theme'

const dragDistance = 6

export function useMailDragSource(message: () => { id: number; subject: string }) {
  const { mail, drag } = useWorkspace()
  /** The selection when the message is in it, else the message alone. */
  const ids = () => mail.selected().includes(message().id) ? mail.selected() : [message().id]
  return {
    onMoveShouldSetResponder: (_: GestureResponderEvent, g: ResponderGestureState) =>
      !isPhone() && Math.hypot(g.dx, g.dy) > dragDistance,
    onResponderGrant: (e: GestureResponderEvent) => {
      const moving = ids()
      drag.start(moving, moving.length > 1 ? `${moving.length} messages` : message().subject || '(No subject)', e.pageX, e.pageY)
    },
    onResponderMove: (e: GestureResponderEvent) => drag.move(e.pageX, e.pageY),
    onResponderRelease: () => {
      const dropped = drag.end()
      if (!dropped) return
      const action = dropped.target.action
      if (action.kind === 'move') {
        void mail.act('move', dropped.ids, { folder: action.folder, mailAccountId: action.mailAccountId })
      } else {
        void mail.act(action.kind, dropped.ids)
      }
    },
    onResponderTerminate: () => drag.cancel(),
  }
}
