import { computed, ref } from 'vue'
import { useAutosave } from './useAutosave'
import type { TagColor } from '../../shared/tag-library'

type PriorityTag = { id: number; name: string; color: TagColor; description: string; bundle: boolean }
type Priority = { order: number[]; bundles: Record<number, boolean> }

/** The list with one item moved, as a new array. */
export function moveItem<T>(list: readonly T[], from: number, to: number) {
  const next = [...list]
  const [item] = next.splice(from, 1)
  if (item !== undefined) next.splice(Math.max(0, Math.min(to, next.length)), 0, item)
  return next
}

const statusCode = (error: unknown) =>
  typeof error === 'object' && error && 'statusCode' in error ? Number(error.statusCode) : undefined

/**
 * Tag priority and the Group in inbox switch. Each reorder saves at once against the order the server
 * last sent; when another window changed it first, the list reloads and says so.
 */
export function useTagPriority<T extends PriorityTag>(
  tags: () => readonly T[] | undefined,
  options: { refresh: () => Promise<unknown>; stored: (tags: T[]) => void },
) {
  const conflict = ref('')
  const announcement = ref('')
  const source = computed<Priority | null>(() => {
    const list = tags()
    return list
      ? { order: list.map(tag => tag.id), bundles: Object.fromEntries(list.map(tag => [tag.id, tag.bundle])) }
      : null
  })

  async function save(value: Priority): Promise<undefined> {
    const current = tags() || []
    conflict.value = ''
    for (const tag of current) {
      const bundle = value.bundles[tag.id]
      if (bundle === undefined || bundle === tag.bundle) continue
      const { name, color, description } = tag
      await $fetch(`/api/tags/${tag.id}`, { method: 'PUT', body: { name, color, description, bundle } })
    }
    const previousOrder = current.map(tag => tag.id)
    if (previousOrder.join() !== value.order.join()) {
      try {
        const saved = await $fetch<{ tags: T[] }>('/api/tags/order', {
          method: 'PUT',
          body: { previousOrder, order: value.order },
        })
        options.stored(saved.tags)
      } catch (error) {
        if (statusCode(error) === 409) {
          conflict.value = 'The tag order changed in another window. The list now shows the latest order.'
          void options.refresh()
        }
        throw error
      }
    } else {
      await options.refresh()
    }
  }

  const autosave = useAutosave(source, { save, fallback: 'Could not save the tag order.' })
  const rows = computed(() => {
    const byId = new Map((tags() || []).map(tag => [tag.id, tag]))
    return autosave.draft.value.order
      .map(id => byId.get(id))
      .filter((tag): tag is T => !!tag)
      .map(tag => ({ ...tag, bundle: autosave.draft.value.bundles[tag.id] ?? tag.bundle }))
  })

  function moveTo(from: number, to: number) {
    const order = autosave.draft.value.order
    if (from === to || !order[from] || to < 0 || to >= order.length) return
    const moved = rows.value[from]
    autosave.change({ order: moveItem(order, from, to) })
    announcement.value = `${moved?.name} moved to position ${to + 1} of ${order.length}`
  }

  function setBundle(id: number, bundle: boolean) {
    autosave.change({ bundles: { ...autosave.draft.value.bundles, [id]: bundle } })
  }

  return { autosave, rows, moveTo, setBundle, conflict, announcement }
}
