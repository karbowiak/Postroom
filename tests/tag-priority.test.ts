// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import { moveItem, useTagPriority } from '../app/composables/useTagPriority'

type Tag = { id: number; name: string; color: 'emerald'; description: string; bundle: boolean }
const tag = (id: number, name: string, bundle = true): Tag => ({
  id,
  name,
  color: 'emerald',
  description: '',
  bundle,
})

afterEach(() => vi.unstubAllGlobals())

function setup(fetch: (url: string, options: { body: Record<string, unknown> }) => unknown) {
  const tags = ref<Tag[]>([tag(1, 'Bills'), tag(2, 'Purchases'), tag(3, 'Work', false)])
  const refresh = vi.fn(async () => {})
  const calls: [string, Record<string, unknown>][] = []
  vi.stubGlobal('$fetch', async (url: string, options: { body: Record<string, unknown> }) => {
    calls.push([url, options.body])
    return await fetch(url, options)
  })
  const priority = useTagPriority(() => tags.value, {
    refresh,
    stored: next => {
      tags.value = next
    },
  })
  return { tags, refresh, calls, priority }
}

describe('tag priority', () => {
  it('moves one item within bounds', () => {
    expect(moveItem([1, 2, 3], 0, 2)).toEqual([2, 3, 1])
    expect(moveItem([1, 2, 3], 2, 0)).toEqual([3, 1, 2])
    expect(moveItem([1, 2, 3], 1, 9)).toEqual([1, 3, 2])
  })

  it('saves each reorder against the order the server last sent and announces the position', async () => {
    const { calls, priority, tags } = setup((_url, { body }) => ({
      tags: (body.order as number[]).map(id => tags.value.find(item => item.id === id)),
    }))
    priority.moveTo(0, 1)
    expect(priority.rows.value.map(row => row.name)).toEqual(['Purchases', 'Bills', 'Work'])
    expect(priority.announcement.value).toBe('Bills moved to position 2 of 3')
    await flushPromises()
    expect(calls).toEqual([['/api/tags/order', { previousOrder: [1, 2, 3], order: [2, 1, 3] }]])
    expect(priority.autosave.state.value).toBe('saved')
    priority.moveTo(2, 0)
    await flushPromises()
    expect(calls[1]).toEqual(['/api/tags/order', { previousOrder: [2, 1, 3], order: [3, 2, 1] }])
  })

  it('saves Group in inbox with the tag fields the server needs', async () => {
    const { calls, priority, refresh } = setup(() => ({ id: 3 }))
    priority.setBundle(3, true)
    expect(priority.rows.value.find(row => row.id === 3)?.bundle).toBe(true)
    await flushPromises()
    expect(calls).toEqual([
      ['/api/tags/3', { name: 'Work', color: 'emerald', description: '', bundle: true }],
    ])
    expect(refresh).toHaveBeenCalled()
  })

  it('reloads and says so when another window changed the order first', async () => {
    const { priority, refresh } = setup(() => {
      throw Object.assign(new Error('Tag order changed. Refresh the list and try again.'), {
        statusCode: 409,
      })
    })
    priority.moveTo(1, 0)
    await flushPromises()
    expect(refresh).toHaveBeenCalled()
    expect(priority.conflict.value).toBe(
      'The tag order changed in another window. The list now shows the latest order.',
    )
    expect(priority.autosave.state.value).toBe('error')
    expect(priority.rows.value.map(row => row.name)).toEqual(['Bills', 'Purchases', 'Work'])
  })

  it('ignores moves past either end', () => {
    const { priority } = setup(() => ({}))
    priority.moveTo(0, -1)
    priority.moveTo(2, 3)
    expect(priority.autosave.dirty.value).toBe(false)
  })
})
