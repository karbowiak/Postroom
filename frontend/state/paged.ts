// Paginated extension of a first-page `Query`, managing cursored "load more" pages,
// scope resets, and same-scope background refresh reloads across Mail, Cards, and Queue views.
import { computed, effect, signal, untracked } from 'nsh'
import type { Accessor } from 'nsh'
import type { Query } from './query'

export interface PagedQueryOptions<First extends Next, Next, Row, Cursor> {
  first: Query<First>
  scopeId: Accessor<string>
  rows: (page: Next) => Row[]
  cursor: (page: Next) => Cursor | null | undefined
  matchesScope?: (page: First, scopeId: string) => boolean
  fetchPage: (cursor: Cursor) => Promise<Next>
  reloadOnRefresh?: boolean
  canLoadMore?: () => boolean
  onScopeChange?: () => void
  onRefresh?: (page: First) => void
  onLoadMoreError?: (error: unknown) => void
}

export function createPagedQuery<First extends Next, Next, Row, Cursor>(
  options: PagedQueryOptions<First, Next, Row, Cursor>,
) {
  const more = signal<{ pages: Row[][]; next: Cursor | null }>({ pages: [], next: null })
  const loadingMore = signal(false)
  let generation = 0
  let lastScope = ''

  const currentFirst = () => {
    const page = options.first.data()
    if (!page) return undefined
    return options.matchesScope && !options.matchesScope(page, options.scopeId()) ? undefined : page
  }

  async function reloadMore(count: number, ticket: number) {
    const pages: Row[][] = []
    const page1 = currentFirst()
    let next = page1 ? (options.cursor(page1) ?? null) : null
    try {
      for (let i = 0; i < count && next !== null; i++) {
        const page = await options.fetchPage(next)
        if (ticket !== generation) return
        pages.push(options.rows(page))
        next = options.cursor(page) ?? null
      }
      if (ticket === generation) more.set({ pages, next })
    } catch {
      // Keep the previously loaded pages on transient refresh errors; scrolling retries from the tail.
    }
  }

  effect(() => {
    const id = options.scopeId()
    const page = options.first.data()
    untracked(() => {
      const ticket = ++generation
      loadingMore.set(false)
      if (id !== lastScope) {
        lastScope = id
        more.set({ pages: [], next: null })
        options.onScopeChange?.()
        return
      }
      if (options.reloadOnRefresh) {
        const matches = page && (!options.matchesScope || options.matchesScope(page, id))
        const count = more().pages.length
        if (matches && count) void reloadMore(count, ticket)
      } else {
        more.set({ pages: [], next: null })
      }
      if (page) options.onRefresh?.(page)
    })
  })

  const pages = computed(() => {
    const first = options.first.data()
    return [first ? options.rows(first) : [], ...more().pages]
  })

  const nextCursor = computed<Cursor | null>(() => {
    const page1 = currentFirst()
    if (!page1) return null
    return more().pages.length ? more().next : (options.cursor(page1) ?? null)
  })

  async function loadMore() {
    const cursor = nextCursor()
    if (cursor === null || loadingMore() || options.canLoadMore?.() === false) return
    const ticket = generation
    loadingMore.set(true)
    try {
      const page = await options.fetchPage(cursor)
      if (ticket === generation) more.set({ pages: [...more().pages, options.rows(page)], next: options.cursor(page) ?? null })
    } catch (error) {
      options.onLoadMoreError?.(error)
    } finally {
      if (ticket === generation) loadingMore.set(false)
    }
  }

  return { pages, more, loadingMore, nextCursor, loadMore }
}
