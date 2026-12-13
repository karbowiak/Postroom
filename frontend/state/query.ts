// A small query cache on nsh signals, the counterpart of the reference's Pinia Colada:
// queries are cached by key and shared between components, invalidated by key prefix after
// writes (and, later, by live-update topics), and mutations invalidate what they change.
import { batch, cleanup, computed, effect, signal, untracked } from 'nsh'
import type { Accessor, Signal } from 'nsh'

export type QueryKey = readonly unknown[]

interface Entry<T> {
  key: string
  data: Signal<T | undefined>
  error: Signal<unknown>
  fetching: Signal<boolean>
  fetcher: () => Promise<T>
  updatedAt: number
  stale: boolean
  needsReload: boolean
  observers: number
  /** When the last observer left; entries without observers are evicted after `gcTime`. */
  releasedAt: number
  promise?: Promise<void>
}

export interface Query<T> {
  /** The latest data; `undefined` until the first load. */
  data: Accessor<T | undefined>
  error: Accessor<unknown>
  /** No data yet and a load is running. */
  loading: Accessor<boolean>
  /** Any load is running, including a refresh behind shown data. */
  fetching: Accessor<boolean>
  refetch(): Promise<void>
}

export interface QueryOptions<T = unknown> {
  /** Milliseconds before cached data is loaded again for a new observer (default 30 s). */
  staleTime?: number
  /** Keep showing the previous key's data while a new key loads (a list changing filter). */
  keepPrevious?: boolean
  /** Seed data already fetched outside this query (considered fresh until invalidated). */
  initialData?: T
}

export interface Mutation<A, R> {
  run(input: A): Promise<R>
  /** Resolves when the reloads the last successful run started have finished. */
  settled(): Promise<void>
  pending: Accessor<boolean>
  error: Accessor<unknown>
}

const serialize = (key: QueryKey) => JSON.stringify(key)

const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * `next`, with every part equal to the matching part of `previous` replaced by that part (structural
 * sharing, as in TanStack Query). A reload that returns the same data gives back `previous` itself,
 * which a signal does not count as a change, so nothing that reads it runs again: a branch would
 * rebuild, a page lose its scroll position. A changed reload keeps its unchanged rows as they were.
 */
export function share<T>(previous: unknown, next: T): T {
  if (previous === next) return next
  if (Array.isArray(previous) && Array.isArray(next)) {
    let same = previous.length === next.length
    const merged = next.map((item, index) => {
      const kept = share(previous[index], item)
      if (kept !== previous[index]) same = false
      return kept
    })
    return (same ? previous : merged) as T
  }
  if (isRecord(previous) && isRecord(next)) {
    const keys = Object.keys(next)
    let same = keys.length === Object.keys(previous).length
    const merged: Record<string, unknown> = {}
    for (const key of keys) {
      merged[key] = share(previous[key], next[key])
      if (merged[key] !== previous[key] || !Object.hasOwn(previous, key)) same = false
    }
    return (same ? previous : merged) as T
  }
  return next
}

/**
 * Whether any of `queries` failed before its data came, as a memo: a branch on it (an error in place
 * of a form) rebuilds only when that flips, not each time a reload brings new data.
 */
export function loadFailed(...queries: Pick<Query<unknown>, 'data' | 'error'>[]): Accessor<boolean> {
  return computed(() => queries.some(query => !!query.error() && !query.data()))
}
const matches = (key: string, prefix: QueryKey) => {
  const head = serialize(prefix).slice(0, -1)
  return key === head + ']' || key.startsWith(head + (prefix.length ? ',' : ''))
}

export interface QueryClientOptions {
  /** Milliseconds an entry nobody observes stays cached (default 5 minutes). */
  gcTime?: number
  /** At most this many unobserved entries stay cached; the least recently released go first (default 50). */
  maxIdle?: number
  /** The clock eviction measures with (tests pass their own). */
  now?: () => number
}

export function createQueryClient(clientOptions: QueryClientOptions = {}) {
  const entries = new Map<string, Entry<unknown>>()
  const gcTime = clientOptions.gcTime ?? 5 * 60_000
  const maxIdle = clientOptions.maxIdle ?? 50
  const clock = clientOptions.now ?? (() => Date.now())

  /**
   * Drops entries nobody observes: those released longer than `gcTime` ago, then the oldest
   * beyond `maxIdle`. Runs as entries are created and released, so it needs no timer.
   */
  function collect() {
    const time = clock()
    const idle: Entry<unknown>[] = []
    for (const entry of entries.values()) {
      if (entry.observers > 0 || entry.promise) continue
      if (time - entry.releasedAt >= gcTime) entries.delete(entry.key)
      else idle.push(entry)
    }
    if (idle.length <= maxIdle) return
    idle.sort((a, b) => a.releasedAt - b.releasedAt)
    for (const entry of idle.slice(0, idle.length - maxIdle)) entries.delete(entry.key)
  }

  function entryFor<T>(key: QueryKey, fetcher: (key: QueryKey) => Promise<T>, initialData?: T): Entry<T> {
    const id = serialize(key)
    let entry = entries.get(id) as Entry<T> | undefined
    if (!entry) {
      collect()
      const hasInitial = initialData !== undefined
      entry = {
        key: id, data: signal<T | undefined>(hasInitial ? initialData : undefined), error: signal<unknown>(undefined), fetching: signal(false),
        fetcher: () => fetcher(key), updatedAt: hasInitial ? clock() : 0, stale: !hasInitial, needsReload: false, observers: 0, releasedAt: clock(),
      }
      entries.set(id, entry as Entry<unknown>)
    }
    return entry
  }

  function load<T>(entry: Entry<T>): Promise<void> {
    if (entry.promise) return entry.promise
    entry.needsReload = false
    entry.fetching.set(true)
    entry.promise = entry.fetcher().then(
      data => batch(() => { entry.data.set(share(entry.data(), data)); entry.error.set(undefined) }),
      error => { entry.error.set(error) },
    ).then(() => {
      entry.updatedAt = clock()
      entry.stale = entry.needsReload
      entry.promise = undefined
      if (entry.needsReload) return load(entry)
      entry.fetching.set(false)
    })
    return entry.promise
  }

  /** A query for `key()`, loaded by `fetcher`. A key of `false` turns it off. */
  function query<T>(key: () => QueryKey | false, fetcher: (key: QueryKey) => Promise<T>, options: QueryOptions<NoInfer<T>> = {}): Query<T> {
    const staleTime = options.staleTime ?? 30_000
    const current = computed(() => {
      const value = key()
      return value === false ? null : entryFor(value, fetcher, options.initialData)
    })
    effect(() => {
      const entry = current()
      if (!entry) return
      entry.observers++
      // An entry evicted while this query was off comes back under its key.
      if (!entries.has(entry.key)) entries.set(entry.key, entry as Entry<unknown>)
      untracked(() => {
        if (entry.stale || clock() - entry.updatedAt > staleTime) void load(entry)
      })
      cleanup(() => {
        entry.observers--
        if (entry.observers === 0) entry.releasedAt = clock()
      })
    })
    let previous: T | undefined
    const data = computed(() => {
      const entry = current()
      if (!entry) return undefined
      const value = entry.data()
      if (value !== undefined) previous = value
      return options.keepPrevious ? value ?? previous : value
    })
    // Memos, so a branch that reads `loading()` runs again only when it flips, not on every new page
    // (a list rebuilt on each refresh would lose its scroll position).
    const loading = computed(() => data() === undefined && Boolean(current()?.fetching()))
    const error = computed(() => current()?.error())
    const fetching = computed(() => Boolean(current()?.fetching()))
    return {
      data,
      error,
      loading,
      fetching,
      refetch: async () => { const entry = current(); if (entry) await load(entry) },
    }
  }

  /** Marks every query under `prefix` stale and reloads the ones on screen. Resolves when they settle. */
  async function invalidate(prefix: QueryKey = []) {
    const loads: Promise<void>[] = []
    for (const entry of entries.values()) {
      if (!matches(entry.key, prefix)) continue
      entry.stale = true
      if (entry.promise) entry.needsReload = true
      if (entry.observers > 0) loads.push(load(entry))
    }
    await Promise.all(loads)
  }

  /** Writes a query's data directly, as an optimistic update or a response that carries it. */
  function setData<T>(key: QueryKey, update: (current: T | undefined) => T | undefined) {
    const entry = entries.get(serialize(key)) as Entry<T> | undefined
    if (entry) entry.data.set(update(entry.data()))
  }

  /**
   * A write. After it succeeds, the keys `invalidates` returns are reloaded. `run` resolves with the
   * write's result at once and the reloads continue in the background, so a slow network does not
   * hold up what follows the write; `settled` resolves when they finish. `awaitInvalidation` waits
   * for them instead, for a caller that reads the reloaded data right after.
   */
  function mutation<A, R>(run: (input: A) => Promise<R>, options: { invalidates?: (input: A, result: R) => QueryKey[]; awaitInvalidation?: boolean } = {}): Mutation<A, R> {
    const pending = signal(false)
    const error = signal<unknown>(undefined)
    let settled: Promise<void> = Promise.resolve()
    return {
      pending, error,
      settled: () => settled,
      async run(input) {
        pending.set(true)
        error.set(undefined)
        try {
          const result = await run(input)
          // A failed reload shows on its own query; it does not fail the write.
          settled = Promise.all((options.invalidates?.(input, result) ?? []).map(invalidate)).then(() => {}, () => {})
          if (options.awaitInvalidation) await settled
          return result
        } catch (failure) {
          error.set(failure)
          throw failure
        } finally {
          pending.set(false)
        }
      },
    }
  }

  /** How many entries the cache holds (tests watch eviction with it). */
  const size = () => entries.size

  return { query, invalidate, setData, mutation, size, collect }
}

export type QueryClient = ReturnType<typeof createQueryClient>
