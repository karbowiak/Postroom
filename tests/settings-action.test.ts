import { describe, expect, it, vi } from 'vitest'
import { useSettingsAction } from '../app/composables/useSettingsAction'

describe('Settings mutations', () => {
  it('keeps pending state until the refresh finishes and prevents overlapping writes', async () => {
    let release!: () => void
    const refresh = vi.fn(
      () =>
        new Promise<void>(resolve => {
          release = resolve
        }),
    )
    const state = useSettingsAction(refresh)
    const write = vi.fn(async () => {})
    const pending = state.act('save', write, 'Save failed.')
    await Promise.resolve()
    expect(state.busy.value).toBe('save')
    await state.act('delete', write, 'Delete failed.')
    expect(write).toHaveBeenCalledTimes(1)
    release()
    await pending
    expect(state.busy.value).toBe('')
    expect(state.error.value).toBe('')
  })
  it('reports failed writes without refreshing, then clears the error on retry', async () => {
    const refresh = vi.fn(async () => {})
    const state = useSettingsAction(refresh)
    await state.act(
      'save',
      async () => {
        throw { data: { message: 'The name is already taken.' } }
      },
      'Save failed.',
    )
    expect(refresh).not.toHaveBeenCalled()
    expect(state.error.value).toBe('The name is already taken.')
    expect(state.busy.value).toBe('')
    await state.act('save', async () => {}, 'Save failed.')
    expect(refresh).toHaveBeenCalledOnce()
    expect(state.error.value).toBe('')
  })
})
