// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { sectionMenuItems } from '../app/utils/collections'

it('keeps section order and sends the selected account even for duplicate names', () => {
  const select = vi.fn()
  const item = { name: 'Archive', account: 2 }
  const groups = sectionMenuItems(
    [
      { label: '', items: [{ name: 'Archive', account: 1 }] },
      { label: 'Work', items: [item] },
    ],
    'folder',
    select,
  )
  expect(groups[0]).toHaveLength(1)
  expect(groups[1]![0]).toEqual({ type: 'label', label: 'Work' })
  const target = groups[1]![1]!
  if ('onSelect' in target) target.onSelect?.()
  expect(select).toHaveBeenCalledWith(item)
})
