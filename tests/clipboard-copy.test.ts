// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { useClipboardCopy } from '../app/composables/useClipboardCopy'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('copies text with the requested feedback and supports silent copies', async () => {
  const add = vi.fn()
  vi.stubGlobal('useToast', () => ({ add }))
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const copy = useClipboardCopy()
  expect(await copy('address', { success: 'Address copied', icon: 'i-lucide-check' })).toBe(true)
  expect(add).toHaveBeenCalledWith({ title: 'Address copied', icon: 'i-lucide-check' })
  await copy('path')
  expect(write).toHaveBeenLastCalledWith('path')
  expect(add).toHaveBeenCalledTimes(1)
})

it('routes failures to a warning, an inline handler, or silence', async () => {
  const add = vi.fn()
  vi.stubGlobal('useToast', () => ({ add }))
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Permission denied'))
  const copy = useClipboardCopy()
  expect(await copy('address', { success: 'Copied' })).toBe(false)
  expect(add).toHaveBeenCalledWith({ title: 'Could not copy to the clipboard', color: 'warning' })
  const onFailure = vi.fn()
  await copy('token', { onFailure })
  expect(onFailure).toHaveBeenCalledOnce()
  await copy('path')
  expect(add).toHaveBeenCalledOnce()
})
