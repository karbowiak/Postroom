// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'

const native = vi.hoisted(() => ({
  platform: 'android' as 'android' | 'desktop' | 'web',
  readPush: vi.fn(),
  notificationPermission: vi.fn(),
  registerPush: vi.fn(),
  clearPush: vi.fn(),
}))
vi.mock('../app/composables/useNative', () => ({ useNative: () => native }))
vi.stubGlobal('computed', computed)
vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
vi.stubGlobal('$fetch', vi.fn())

const { useNotifications } = await import('../app/composables/useNotifications')
const off = { supported: true, enabled: false, id: null, permission: 'default', routes: ['unifiedpush'] }

describe('notification auto-registration', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    native.platform = 'android'
    native.readPush.mockResolvedValue(off)
    native.notificationPermission.mockResolvedValue('granted')
    native.registerPush.mockResolvedValue({ enabled: true, id: 'device-1', transport: 'unifiedpush' })
  })

  it('signs up an app device that is not registered', async () => {
    const notifications = useNotifications('account-1')
    await notifications.autoRegister()
    expect(native.notificationPermission).toHaveBeenCalledWith(true)
    expect(native.registerPush).toHaveBeenCalledOnce()
    expect(notifications.state.value.enabled).toBe(true)
  })

  it('leaves browsers, blocked devices and devices without a route alone', async () => {
    native.platform = 'web'
    await useNotifications('account-1').autoRegister()
    native.platform = 'android'
    native.readPush.mockResolvedValue({ ...off, permission: 'denied' })
    await useNotifications('account-1').autoRegister()
    native.readPush.mockResolvedValue({ ...off, routes: [] })
    await useNotifications('account-1').autoRegister()
    expect(native.registerPush).not.toHaveBeenCalled()
  })

  it('keeps notifications off on a device where they were turned off', async () => {
    const notifications = useNotifications('account-1')
    notifications.state.value.id = 'device-1'
    await notifications.disable()
    await useNotifications('account-1').autoRegister()
    expect(native.registerPush).not.toHaveBeenCalled()

    await notifications.enable()
    native.registerPush.mockClear()
    await useNotifications('account-1').autoRegister()
    expect(native.registerPush).toHaveBeenCalledOnce()
  })
})
