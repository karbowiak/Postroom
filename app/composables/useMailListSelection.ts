import { nextTick, ref, type Ref } from 'vue'

type Row = { id: number | string }
type Options = {
  rows: () => readonly Row[]
  selected: () => readonly (number | string)[]
  selectable: () => boolean
  select: (ids: number[]) => void
  read: (id: number | string) => void
  list: Ref<HTMLElement | undefined>
}

const navigationKeys = ['ArrowDown', 'ArrowUp', 'Home', 'End']

/**
 * Selection and arrow keys for a message list. Plain click opens; Cmd/Ctrl+click toggles; Shift+click
 * selects a range from the anchor, the last row clicked with a modifier or checkbox. Index values refer
 * to `rows`, so a grouped list passes its visible messages in display order.
 */
export function useMailListSelection(options: Options) {
  const anchor = ref<number | null>(null)
  const current = () => options.selected() as number[]

  function targets(row: Row) {
    const id = Number(row.id)
    return current().includes(id) ? current() : [id]
  }
  function rangeTo(index: number) {
    const start = anchor.value ?? index
    const [from, to] = start < index ? [start, index] : [index, start]
    const range = options
      .rows()
      .slice(from, to + 1)
      .map(row => Number(row.id))
    return [...new Set([...current(), ...range])]
  }
  function toggled(id: number) {
    return current().includes(id) ? current().filter(item => item !== id) : [...current(), id]
  }
  function rowClick(event: MouseEvent, row: Row, index: number) {
    if (options.selectable() && (event.metaKey || event.ctrlKey)) {
      options.select(toggled(Number(row.id)))
      anchor.value = index
    } else if (options.selectable() && event.shiftKey) {
      options.select(rangeTo(index))
    } else {
      options.read(row.id)
    }
  }
  function checkboxClick(event: MouseEvent, row: Row, index: number) {
    options.select(event.shiftKey ? rangeTo(index) : toggled(Number(row.id)))
    if (!event.shiftKey) anchor.value = index
  }
  function selectAll(event: KeyboardEvent) {
    if (!options.selectable() || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'a') return
    event.preventDefault()
    options.select(options.rows().map(row => Number(row.id)))
  }
  function nextIndex(key: string, index: number) {
    if (key === 'ArrowDown') return index + 1
    if (key === 'ArrowUp') return index - 1
    return key === 'Home' ? 0 : options.rows().length - 1
  }
  async function navigate(event: KeyboardEvent, index: number) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
    if (!navigationKeys.includes(event.key)) return
    event.preventDefault()
    const rows = options.rows()
    const row = rows[Math.max(0, Math.min(nextIndex(event.key, index), rows.length - 1))]
    if (!row) return
    options.read(row.id)
    await nextTick()
    const button = options.list.value?.querySelector<HTMLButtonElement>(`[data-message-id="${row.id}"]`)
    button?.focus({ preventScroll: true })
    button?.scrollIntoView?.({ block: 'nearest' })
  }

  return { anchor, targets, rowClick, checkboxClick, selectAll, navigate }
}
