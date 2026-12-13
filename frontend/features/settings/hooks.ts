// Stateful composables shared by Settings sections: autosave, async actions, and loaded-once form drafts.
import { batch, cleanup, computed, effect, signal, untracked } from 'nsh'
import type { Accessor } from 'nsh'
import { errorMessage } from '../../api/errors'

export type AutosaveState = 'idle' | 'saving' | 'saved' | 'error'
export interface AutosaveSource {
  state: Accessor<AutosaveState>
  error: Accessor<string>
  retry: () => void
}

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Saves a settings form as it changes, the reference's useAutosave. `change` saves at once
 * (switches, choices); `edit` waits for a pause (text), and `flush` saves the waiting edit now.
 * One request runs at a time and only the newest value is sent. A failed save puts the last
 * saved value back and keeps the failed one for `retry`. Invalid values show `errors` and do not save.
 */
export function useAutosave<T extends object>(source: Accessor<T | undefined | null>, options: {
  save: (value: T) => Promise<T | undefined | void>
  validate?: (value: T) => Partial<Record<keyof T, string>>
  delay?: number
  fallback?: string
}) {
  const saved = signal<T | null>(null)
  const draft = signal<T | null>(null)
  const state = signal<AutosaveState>('idle')
  const error = signal('')
  const errors = signal<Partial<Record<keyof T, string>>>({})
  let failed: T | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  cleanup(() => clearTimeout(timer))
  let running = false
  let again = false
  const pending = () => running || !!timer
  const dirty = computed(() => !same(draft(), saved()))

  // Server data that changes elsewhere replaces an untouched form.
  effect(() => {
    const value = source()
    untracked(() => {
      if (!value || pending() || (saved() && !same(draft(), saved()))) return
      if (!same(value, saved())) batch(() => { saved.set(copy(value)); draft.set(copy(value)) })
    })
  })

  function check() {
    const value = draft()
    errors.set(value ? options.validate?.(value) ?? {} : {})
    return !Object.values(errors()).some(Boolean)
  }

  async function run() {
    clearTimeout(timer)
    timer = undefined
    if (running) { again = true; return }
    if (!check() || !dirty()) return
    running = true
    state.set('saving')
    error.set('')
    const value = copy(draft()!)
    try {
      const result = await options.save(copy(value))
      saved.set(copy((result as T | undefined) || value))
      if (same(draft(), value)) draft.set(copy(saved()!))
      failed = null
      state.set('saved')
    } catch (cause) {
      failed = value
      again = false
      if (saved()) draft.set(copy(saved()!))
      error.set(errorMessage(cause, options.fallback || 'Could not save this change.'))
      state.set('error')
    } finally {
      running = false
      if (again) { again = false; void run() }
    }
  }

  function schedule(wait: number) {
    clearTimeout(timer)
    timer = undefined
    if (!check()) return
    if (wait <= 0) void run()
    else timer = setTimeout(() => void run(), wait)
  }

  return {
    /** The form's value; read it in JSX. Undefined until the source loads. */
    draft: () => draft(),
    state, error, errors, dirty,
    change(patch: Partial<T>) {
      const current = draft()
      if (!current) return
      draft.set({ ...current, ...patch })
      schedule(0)
    },
    edit(patch: Partial<T>) {
      const current = draft()
      if (!current) return
      draft.set({ ...current, ...patch })
      schedule(options.delay ?? 800)
    },
    flush() {
      if (timer || dirty()) schedule(0)
    },
    retry() {
      if (!failed) return
      draft.set(copy(failed))
      schedule(0)
    },
  }
}

/**
 * The pending, error and notice lifecycle of a settings action, the reference's useSettingsAction.
 * `work` may return the notice text to show. `onError` sends failures elsewhere (a toast).
 */
export function useSettingsAction(refresh?: () => Promise<unknown>, options: { onError?: (message: string) => void } = {}) {
  const busy = signal('')
  const error = signal('')
  const notice = signal('')
  async function act(name: string, work: () => Promise<unknown>, fallback: string) {
    if (busy()) return
    busy.set(name)
    error.set('')
    notice.set('')
    try {
      const done = await work()
      await refresh?.()
      if (typeof done === 'string') notice.set(done)
    } catch (cause) {
      const message = errorMessage(cause, fallback)
      if (options.onError) options.onError(message)
      else error.set(message)
    } finally {
      busy.set('')
    }
  }
  return { busy, error, notice, act }
}

/**
 * Holds a save-on-submit form draft initialized once from `source()`, tracking `changed`, `prior`, and `reset()`.
 */
export function useDraft<T extends object>(source: Accessor<T | undefined | null>, initial: T) {
  const draft = signal<T>(copy(initial))
  const original = signal(JSON.stringify(initial))
  let filled = false
  effect(() => {
    const loaded = source()
    if (!loaded) return
    untracked(() => {
      if (filled) return
      filled = true
      const value = copy(loaded)
      draft.set(value)
      original.set(JSON.stringify(value))
    })
  })
  const set = (patch: Partial<T>) => draft.set({ ...draft(), ...patch })
  const changed = () => JSON.stringify(draft()) !== original()
  const prior = () => JSON.parse(original()) as T
  const reset = (value: T) => {
    const cloned = copy(value)
    draft.set(cloned)
    original.set(JSON.stringify(cloned))
  }
  return { draft, set, changed, prior, reset }
}
