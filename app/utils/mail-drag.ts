// Dragging mail onto folders. The payload uses a private MIME type, so text fields and other
// apps ignore it and folder targets can tell mail drags apart from anything else.
const mailType = 'application/x-postroom-mail'

export function startMailDrag(event: DragEvent, ids: number[]) {
  if (!event.dataTransfer) return
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData(mailType, JSON.stringify(ids))
  // A compact badge follows the pointer instead of a ghost of the whole row.
  const badge = document.createElement('div')
  badge.className = 'mail-drag-badge'
  badge.textContent = ids.length === 1 ? '1 message' : `${ids.length} messages`
  document.body.append(badge)
  event.dataTransfer.setDragImage(badge, -12, -12)
  setTimeout(() => badge.remove())
}

export function isMailDrag(event: DragEvent) {
  return !!event.dataTransfer?.types.includes(mailType)
}

export function droppedMail(event: DragEvent): number[] {
  try {
    const ids = JSON.parse(event.dataTransfer?.getData(mailType) || '[]')
    return Array.isArray(ids) ? ids.filter(id => Number.isInteger(id)) : []
  } catch {
    return []
  }
}
