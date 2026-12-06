// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { createDragType } from '../app/utils/drag'
import { useDropTarget } from '../app/composables/useDropTarget'
import { mailDrag } from '../app/utils/mail-drag'

function dragEvent(type: string, transfer: DataTransfer): DragEvent {
  // Happy DOM does not implement DragEventInit.dataTransfer.
  const event = new Event(type, { cancelable: true })
  return Object.assign(event, { dataTransfer: transfer }) as DragEvent
}

it('accepts a drop only on allowed targets and clears the highlight when it ends', () => {
  const drag = createDragType('application/x-postroom-event', value =>
    typeof value === 'string' ? value : null,
  )
  const transfer = new DataTransfer()
  const event = (type: string) => dragEvent(type, transfer)
  drag.start(event('dragstart'), 'event-1')
  const target = useDropTarget<number, string>(drag)
  const over = event('dragover')
  target.over(over, 1, false)
  expect(over.defaultPrevented).toBe(false)
  expect(target.target.value).toBeNull()
  target.over(over, 2)
  expect(over.defaultPrevented).toBe(true)
  expect(target.target.value).toBe(2)
  const handler = vi.fn()
  target.drop(event('drop'), handler)
  expect(handler).toHaveBeenCalledWith('event-1')
  expect(target.target.value).toBeNull()
})

it('rejects invalid mail payloads and keeps only integer IDs from arrays', () => {
  const transfer = new DataTransfer()
  const event = dragEvent('drop', transfer)
  transfer.setData('application/x-postroom-mail', '{broken')
  expect(mailDrag.read(event)).toBeNull()
  transfer.setData('application/x-postroom-mail', '[3, "4", null, 7]')
  expect(mailDrag.read(event)).toEqual([3, 7])
})
