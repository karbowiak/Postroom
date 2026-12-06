// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { preferredNativePushRoute, useNativeBridge } from '../app/composables/useNativeBridge'
import { useNativeMailSwipe } from '../app/composables/useNativeMailSwipe'

const { platform, available, impact, getState, configurePush, clearPush } = vi.hoisted(() => ({
  platform: vi.fn(),
  available: vi.fn(),
  impact: vi.fn().mockResolvedValue(undefined),
  getState: vi.fn().mockResolvedValue({ permission: 'granted', unifiedPush: true }),
  configurePush: vi.fn(),
  clearPush: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: platform, isPluginAvailable: available },
  registerPlugin: () => ({ getState, configurePush, clearPush }),
}))
vi.mock('@capacitor/haptics', () => ({ ImpactStyle: { Light: 'LIGHT' }, Haptics: { impact } }))

function touch(clientX: number, clientY = 10) {
  return new PointerEvent('pointermove', {
    clientX,
    clientY,
    pointerId: 1,
    isPrimary: true,
    pointerType: 'touch',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  platform.mockReturnValue('web')
  available.mockReturnValue(true)
})

describe('Android bridge', () => {
  it('does nothing on the web', async () => {
    const bridge = useNativeBridge()
    expect(bridge.android).toBe(false)
    bridge.lightImpact()
    expect(await bridge.pushState()).toBe(null)
    expect(await bridge.requestPushPermission()).toBe(null)
    expect(await bridge.register('fcm', '')).toBe(null)
    await bridge.configurePush({ id: 'device', accountId: 'account', transport: 'fcm', preview: false })
    await bridge.clearPush()
    expect(impact).not.toHaveBeenCalled()
    expect(getState).not.toHaveBeenCalled()
    expect(configurePush).not.toHaveBeenCalled()
    expect(clearPush).not.toHaveBeenCalled()
  })

  it('prefers UnifiedPush and uses FCM only when available', () => {
    expect(preferredNativePushRoute(true, true)).toBe('unifiedpush')
    expect(preferredNativePushRoute(true, false)).toBe('unifiedpush')
    expect(preferredNativePushRoute(false, true)).toBe('fcm')
    expect(preferredNativePushRoute(false, false)).toBe(null)
  })

  it('pulses at each crossed swipe threshold and when dispatching a mail action', () => {
    platform.mockReturnValue('android')
    const act = vi.fn()
    const swipe = useNativeMailSwipe(act)
    swipe.begin(touch(220), 12)
    swipe.move(touch(170))
    expect(impact).not.toHaveBeenCalled()
    swipe.move(touch(145))
    swipe.move(touch(128))
    swipe.move(touch(50))
    expect(impact).toHaveBeenCalledTimes(2)
    expect(swipe.hint.value?.action).toBe('trash')
    swipe.finish(touch(50))
    expect(act).toHaveBeenCalledExactlyOnceWith('trash', 12)
    expect(impact).toHaveBeenCalledTimes(3)
    expect(swipe.suppressClick(new MouseEvent('click', { detail: 1, cancelable: true }), 12)).toBe(true)
    swipe.begin(touch(220), 12)
    swipe.move(touch(215, 70))
    swipe.finish(touch(130, 110))
    expect(act).toHaveBeenCalledTimes(1)
  })
})
