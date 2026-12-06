import { createDragType } from './drag'

export const mailDrag = createDragType('application/x-postroom-mail', value =>
  Array.isArray(value) ? value.filter((id): id is number => Number.isInteger(id)) : null,
)

export function startMailDrag(event: DragEvent, ids: number[]) {
  if (!event.dataTransfer) return
  mailDrag.start(event, ids)
  // A compact badge follows the pointer instead of a ghost of the whole row.
  const badge = document.createElement('div')
  badge.className = 'mail-drag-badge'
  badge.textContent = ids.length === 1 ? '1 message' : `${ids.length} messages`
  document.body.append(badge)
  event.dataTransfer.setDragImage(badge, -12, -12)
  setTimeout(() => badge.remove())
}
