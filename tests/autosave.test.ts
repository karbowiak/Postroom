import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { useAutosave } from '../app/composables/useAutosave'

type Form = { name: string; enabled: boolean }

function setup(save: (value: Form) => Promise<Form | undefined>, source = ref<Form | null>(null)) {
  source.value ??= { name: 'Ada', enabled: false }
  const autosave = useAutosave(source, {
    save,
    delay: 500,
    validate: value => ({ name: value.name.length > 5 ? 'Too long.' : '' }),
  })
  return { source, autosave }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('Autosave', () => {
  it('saves a change at once and shows that it saved', async () => {
    const save = vi.fn(async (value: Form) => value)
    const { autosave } = setup(save)
    autosave.change({ enabled: true })
    expect(autosave.state.value).toBe('saving')
    await vi.runAllTimersAsync()
    expect(save).toHaveBeenCalledExactlyOnceWith({ name: 'Ada', enabled: true })
    expect(autosave.state.value).toBe('saved')
    expect(autosave.dirty.value).toBe(false)
  })

  it('waits for a pause in typing, sends only the newest text, and saves at once on blur', async () => {
    const save = vi.fn(async (value: Form) => value)
    const { autosave } = setup(save)
    autosave.edit({ name: 'A' })
    await vi.advanceTimersByTimeAsync(300)
    autosave.edit({ name: 'Al' })
    await vi.advanceTimersByTimeAsync(300)
    expect(save).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(250)
    expect(save).toHaveBeenCalledExactlyOnceWith({ name: 'Al', enabled: false })

    autosave.edit({ name: 'Alan' })
    autosave.flush()
    await vi.advanceTimersByTimeAsync(0)
    expect(save).toHaveBeenLastCalledWith({ name: 'Alan', enabled: false })
    expect(save).toHaveBeenCalledTimes(2)
    // Nothing changed since, so a second blur does not save again.
    autosave.flush()
    await vi.runAllTimersAsync()
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('runs one save at a time and sends the newest value after it', async () => {
    let release!: () => void
    const save = vi.fn(
      (value: Form) =>
        new Promise<Form>(resolve => {
          release = () => resolve(value)
        }),
    )
    const { autosave } = setup(save)
    autosave.change({ enabled: true })
    autosave.change({ name: 'Bea' })
    expect(save).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenLastCalledWith({ name: 'Bea', enabled: true })
    release()
    await vi.runAllTimersAsync()
    expect(autosave.draft.value).toEqual({ name: 'Bea', enabled: true })
    expect(autosave.state.value).toBe('saved')
  })

  it('rolls the control back when the save fails, and retries the failed value', async () => {
    const save = vi.fn(async (_value: Form): Promise<Form | undefined> => {
      throw { data: { message: 'The server is busy.' } }
    })
    const { autosave } = setup(save)
    autosave.change({ enabled: true })
    await vi.runAllTimersAsync()
    expect(autosave.state.value).toBe('error')
    expect(autosave.error.value).toBe('The server is busy.')
    expect(autosave.draft.value).toEqual({ name: 'Ada', enabled: false })

    save.mockImplementation(async value => value)
    autosave.retry()
    await vi.runAllTimersAsync()
    expect(save).toHaveBeenLastCalledWith({ name: 'Ada', enabled: true })
    expect(autosave.draft.value).toEqual({ name: 'Ada', enabled: true })
    expect(autosave.state.value).toBe('saved')
    expect(autosave.error.value).toBe('')
  })

  it('shows a validation error next to the field and does not save invalid input', async () => {
    const save = vi.fn(async (value: Form) => value)
    const { autosave } = setup(save)
    autosave.edit({ name: 'Bartholomew' })
    autosave.flush()
    await vi.runAllTimersAsync()
    expect(save).not.toHaveBeenCalled()
    expect(autosave.errors.value.name).toBe('Too long.')
    expect(autosave.draft.value.name).toBe('Bartholomew')
    autosave.edit({ name: 'Bart' })
    await vi.runAllTimersAsync()
    expect(autosave.errors.value.name).toBe('')
    expect(save).toHaveBeenCalledExactlyOnceWith({ name: 'Bart', enabled: false })
  })

  it('keeps what the server stored, and follows server changes while the form is untouched', async () => {
    const save = vi.fn(async (value: Form) => ({ ...value, name: value.name.trim() }))
    const { autosave, source } = setup(save)
    autosave.edit({ name: ' Eve ' })
    await vi.runAllTimersAsync()
    expect(autosave.draft.value.name).toBe('Eve')
    source.value = { name: 'Eve', enabled: true }
    await nextTick()
    expect(autosave.draft.value).toEqual({ name: 'Eve', enabled: true })
    // An unsaved edit wins over a server change.
    autosave.edit({ name: 'Ivy' })
    source.value = { name: 'Zed', enabled: true }
    await nextTick()
    expect(autosave.draft.value.name).toBe('Ivy')
  })

  it('fills the form when the saved value arrives after it starts', async () => {
    const source = ref<Form | null>(null)
    const autosave = useAutosave(source, { save: async () => undefined })
    source.value = { name: 'Late', enabled: true }
    await nextTick()
    expect(autosave.draft.value).toEqual({ name: 'Late', enabled: true })
  })
})
