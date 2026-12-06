import { computed, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue'
import { requestErrorMessage } from '~/utils/request-error'

export type AutosaveState = 'idle' | 'saving' | 'saved' | 'error'
export type AutosaveErrors<T> = Partial<Record<keyof T, string>>

export interface AutosaveOptions<T> {
  /** Sends the value. Resolve with what the server stored, or nothing to keep the value as sent. */
  save: (value: T) => Promise<T | undefined>
  /** Messages for fields that block the save. An empty object means the value is valid. */
  validate?: (value: T) => AutosaveErrors<T>
  /** Pause after a text edit before it saves, in milliseconds. */
  delay?: number
  /** The error text when the request gives none. */
  fallback?: string
}

/** The part of an autosave that `AutosaveStatus` shows. */
export interface AutosaveStatusSource {
  state: Ref<AutosaveState>
  error: Ref<string>
  retry: () => void
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Saves a settings form as it changes. `change` saves at once (switches, choices, selects); `edit`
 * waits for a pause (text), and `flush` saves the waiting edit now (blur). One request runs at a
 * time and only the newest value is sent. A failed save puts the last saved value back and keeps
 * the failed one for `retry`. Invalid values show `errors` and do not save.
 */
export function useAutosave<T extends object>(
  source: MaybeRefOrGetter<T | null | undefined>,
  options: AutosaveOptions<T>,
) {
  const initial = toValue(source)
  const saved = ref(initial ? copy(initial) : null) as Ref<T | null>
  const draft = ref(initial ? copy(initial) : {}) as Ref<T>
  const state = ref<AutosaveState>('idle')
  const error = ref('')
  const errors = ref({}) as Ref<AutosaveErrors<T>>
  let failed: T | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let again = false

  const pending = () => running || !!timer
  const dirty = computed(() => !same(draft.value, saved.value))

  // Server data that changes elsewhere (another tab, a live event) replaces an untouched form.
  watch(
    () => toValue(source),
    value => {
      if (!value || pending() || (saved.value && dirty.value)) return
      saved.value = copy(value)
      draft.value = copy(value)
    },
    { deep: true },
  )

  function check() {
    errors.value = options.validate?.(draft.value) ?? {}
    return !Object.values(errors.value).some(Boolean)
  }

  async function run() {
    clearTimeout(timer)
    timer = undefined
    if (running) {
      again = true
      return
    }
    if (!check() || !dirty.value) return
    running = true
    state.value = 'saving'
    error.value = ''
    const value = copy(draft.value)
    try {
      const result = await options.save(copy(value))
      saved.value = copy(result || value)
      // Edits made during the request stay; otherwise show what the server stored.
      if (same(draft.value, value)) draft.value = copy(saved.value)
      failed = null
      state.value = 'saved'
    } catch (cause) {
      failed = value
      clearTimeout(timer)
      timer = undefined
      again = false
      if (saved.value) draft.value = copy(saved.value)
      error.value = requestErrorMessage(cause, options.fallback || 'Could not save this change.')
      state.value = 'error'
    } finally {
      running = false
      if (again) {
        again = false
        void run()
      }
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
    draft,
    state,
    error,
    errors,
    dirty,
    /** Apply a change and save it at once. */
    change(patch: Partial<T>) {
      draft.value = { ...draft.value, ...patch }
      schedule(0)
    },
    /** Apply a text edit and save it after a pause. */
    edit(patch: Partial<T>) {
      draft.value = { ...draft.value, ...patch }
      schedule(options.delay ?? 800)
    },
    /** Save a waiting edit now. */
    flush() {
      if (timer || dirty.value) schedule(0)
    },
    /** Send the value that failed again. */
    retry() {
      if (!failed) return
      draft.value = copy(failed)
      schedule(0)
    },
  }
}
