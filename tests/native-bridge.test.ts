// @vitest-environment happy-dom
import { globSync, readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  impact,
  getState,
  configurePush,
  clearPush,
  unifiedPush,
  fcm,
  invoke,
  fetch,
  registerPlugin,
  changeServer,
  setEdgeSwipe,
  checkForUpdate,
  installUpdate,
  listenForUpdateProgress,
  openExternal,
} = vi.hoisted(() => ({
  impact: vi.fn().mockResolvedValue(undefined),
  getState: vi.fn(),
  configurePush: vi.fn().mockResolvedValue(undefined),
  clearPush: vi.fn().mockResolvedValue(undefined),
  changeServer: vi.fn().mockResolvedValue(undefined),
  setEdgeSwipe: vi.fn().mockResolvedValue(undefined),
  unifiedPush: vi.fn(),
  fcm: vi.fn(),
  invoke: vi.fn(),
  fetch: vi.fn(),
  registerPlugin: vi.fn(),
  checkForUpdate: vi.fn(),
  installUpdate: vi.fn(),
  listenForUpdateProgress: vi.fn(),
  openExternal: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { isPluginAvailable: () => true },
  registerPlugin: (name: string) => {
    registerPlugin()
    if (name === 'PostroomUpdates') {
      return { checkForUpdate, install: installUpdate, addListener: listenForUpdateProgress }
    }
    return {
      getState,
      configurePush,
      clearPush,
      registerUnifiedPush: unifiedPush,
      changeServer,
      setEdgeSwipe,
      openExternal,
    }
  },
}))
vi.mock('@capacitor/haptics', () => ({ ImpactStyle: { Light: 'LIGHT' }, Haptics: { impact } }))
vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener(event: string, callback: (result: { value: string }) => void) {
      if (event === 'registration') {
        fcm.mockImplementation(() => callback({ value: 'sample-fcm-registration-token' }))
      }
      return Promise.resolve({ remove: vi.fn() })
    },
    register: () => fcm(),
  },
}))

const preferences = { preview: false, alwaysNotify: false }

function touch(clientX: number, clientY = 10) {
  return new PointerEvent('pointermove', {
    clientX,
    clientY,
    pointerId: 1,
    isPrimary: true,
    pointerType: 'touch',
  })
}

function android() {
  vi.stubGlobal('Capacitor', { getPlatform: () => 'android', isPluginAvailable: () => true })
}
function desktop() {
  vi.stubGlobal('postroomDesktop', true)
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  localStorage.clear()
  vi.stubGlobal(
    '$fetch',
    fetch.mockResolvedValue({ id: 'device', publicKey: 'AAAAAAAA', fcmAvailable: true }),
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('Native platform', () => {
  it('opens a browser link in a new tab without an opener or referrer on the web', async () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)
    const { useNative } = await import('../app/composables/useNative')
    const native = useNative()
    expect(native.listenForExternalLinks(vi.fn())).toBeUndefined()
    await native.openExternal('https://example.test/path')
    await native.openExternal('javascript:void(0)')
    await native.openExternal('https://alice:secret@example.test')
    expect(open).toHaveBeenCalledExactlyOnceWith('https://example.test/path', '_blank', 'noopener,noreferrer')
  })

  it('hands map, release, or same-origin attachment links to the desktop opener', async () => {
    desktop()
    invoke.mockResolvedValue(undefined)
    const { useNative } = await import('../app/composables/useNative')
    const native = useNative()
    const links = [
      '/api/mail/12/attachments/0?preview=1',
      'https://www.openstreetmap.org/',
      'https://github.com/karbowiak/Postroom/releases',
    ]
    for (const link of links) await native.openExternal(link)
    expect(invoke.mock.calls).toEqual(
      links.map(link => ['open_external', { url: new URL(link, location.href).href }]),
    )
  })

  it('handles only trusted new-tab links in the workspace', async () => {
    const { nativeBrowserLink } = await import('../app/utils/native/external-links')
    const anchor = document.createElement('a')
    const child = document.createElement('span')
    anchor.append(child)
    anchor.href = 'https://example.test/attachment'
    anchor.target = '_blank'
    function activate(isTrusted = true, prevented = false) {
      const event = new MouseEvent('click', { cancelable: true })
      Object.defineProperties(event, { isTrusted: { value: isTrusted }, target: { value: child } })
      if (prevented) event.preventDefault()
      return nativeBrowserLink(event)
    }
    expect(activate()).toBe(anchor.href)
    expect(activate(false)).toBeNull()
    expect(activate(true, true)).toBeNull()
    anchor.download = 'file.pdf'
    expect(activate()).toBeNull()
    anchor.removeAttribute('download')
    anchor.target = '_self'
    expect(activate()).toBeNull()
  })

  it('uses the Android browser intent and leaves the workspace address in place if opening fails', async () => {
    android()
    const { useNative } = await import('../app/composables/useNative')
    const native = useNative()
    const current = location.href
    openExternal.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('No browser available'))
    await native.openExternal('https://example.test/link')
    await expect(native.openExternal('https://example.test/link')).rejects.toThrow('No browser available')
    expect(openExternal).toHaveBeenCalledTimes(2)
    expect(openExternal).toHaveBeenLastCalledWith({ url: 'https://example.test/link' })
    expect(location.href).toBe(current)
  })
  it('detects the injected shell without importing a plugin and caches the result in the document', async () => {
    const { detectNativePlatform, nativePlatform } = await import('../app/utils/native/platform')
    expect(detectNativePlatform()).toBe('web')
    expect(detectNativePlatform({ Capacitor: { getPlatform: () => 'android' } })).toBe('web')
    android()
    expect(nativePlatform()).toBe('android')
    desktop()
    expect(nativePlatform()).toBe('android')
    expect(detectNativePlatform({ postroomDesktop: true })).toBe('desktop')
    expect(registerPlugin).not.toHaveBeenCalled()
  })

  it('uses the service worker for Web Push and leaves native-only features idle', async () => {
    const registration = {
      active: { postMessage: vi.fn((_message, [port]: MessagePort[]) => port!.postMessage({ ok: true })) },
      pushManager: {
        getSubscription: vi.fn().mockResolvedValue(null),
        subscribe: vi.fn().mockResolvedValue({ toJSON: () => ({ endpoint: 'synthetic' }) }),
      },
    }
    const worker = { ready: Promise.resolve(registration), register: vi.fn().mockResolvedValue(registration) }
    vi.stubGlobal('navigator', { serviceWorker: worker })
    const { useNative } = await import('../app/composables/useNative')
    const native = useNative()
    expect(native.serverAddress).toBeNull()
    expect(native.touchMailSwipe).toBe(false)
    expect(await native.lightImpact()).toBeUndefined()
    expect(await native.setUnreadCount(2)).toBeUndefined()
    native.listenForNotifications(() => ({ id: 'device', preview: false })).stop()
    await native.registerPush('account', preferences)
    expect(worker.register).toHaveBeenCalledWith('/notifications-sw.js', {
      scope: '/',
      updateViaCache: 'none',
    })
    expect(fetch).toHaveBeenLastCalledWith('/api/settings/notifications', {
      method: 'PUT',
      body: { subscription: { endpoint: 'synthetic' }, ...preferences },
    })
    expect(invoke).not.toHaveBeenCalled()
    expect(registerPlugin).not.toHaveBeenCalled()
    expect(impact).not.toHaveBeenCalled()
  })

  it('prefers UnifiedPush on Android and falls back to FCM when the distributor is absent', async () => {
    android()
    const { useNative } = await import('../app/composables/useNative')
    const native = useNative()
    unifiedPush.mockResolvedValue({
      endpoint: 'https://push.example.test/device',
      keys: { p256dh: 'public', auth: 'secret' },
    })
    getState.mockResolvedValue({ permission: 'granted', unifiedPush: true, googleServices: true })
    await native.registerPush('account', preferences)
    expect(fetch).toHaveBeenLastCalledWith(
      '/api/settings/notifications',
      expect.objectContaining({
        method: 'PUT',
        body: expect.objectContaining({ transport: 'unifiedpush' }),
      }),
    )
    expect(fcm).not.toHaveBeenCalled()

    getState.mockResolvedValue({ permission: 'granted', unifiedPush: false, googleServices: true })
    await native.registerPush('account', preferences)
    expect(fetch).toHaveBeenLastCalledWith(
      '/api/settings/notifications',
      expect.objectContaining({
        method: 'PUT',
        body: expect.objectContaining({
          transport: 'fcm',
          subscription: { token: 'sample-fcm-registration-token' },
        }),
      }),
    )
    expect(configurePush).toHaveBeenLastCalledWith({
      accountId: 'account',
      id: 'device',
      transport: 'fcm',
      preview: false,
    })
  })

  it('only offers the phone menu action when the Android shell advertises it', async () => {
    android()
    const { useNative } = await import('../app/composables/useNative')
    expect(useNative().canChangeServerFromWorkspace).toBe(false)
    await useNative().changeServer()
    expect(changeServer).not.toHaveBeenCalled()
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'android',
      isPluginAvailable: () => true,
      PluginHeaders: [{ name: 'PostroomNative', methods: [{ name: 'changeServer' }] }],
    })
    expect(useNative().canChangeServerFromWorkspace).toBe(true)
    await useNative().changeServer()
    expect(changeServer).toHaveBeenCalledTimes(1)
  })

  it('reserves the left edge for the menu only on shells that can', async () => {
    android()
    const { useNative } = await import('../app/composables/useNative')
    useNative().setEdgeSwipe(true)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(setEdgeSwipe).not.toHaveBeenCalled()
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'android',
      isPluginAvailable: () => true,
      PluginHeaders: [{ name: 'PostroomNative', methods: [{ name: 'setEdgeSwipe' }] }],
    })
    useNative().setEdgeSwipe(true)
    await vi.waitFor(() => expect(setEdgeSwipe).toHaveBeenCalledExactlyOnceWith({ enabled: true }))
  })

  it('checks for stable releases and falls back to the release page if Android rejects the APK', async () => {
    vi.stubGlobal('Capacitor', {
      getPlatform: () => 'android',
      isPluginAvailable: (name: string) => name === 'PostroomNative',
    })
    const { useNative } = await import('../app/composables/useNative')
    expect(useNative().updates).toBeNull()
    android()
    const remove = vi.fn().mockResolvedValue(undefined)
    const progress = vi.fn()
    listenForUpdateProgress.mockResolvedValue({ remove })
    installUpdate.mockRejectedValue(new Error('Certificate mismatch'))
    openExternal.mockResolvedValue(undefined)
    const release = { tag: 'v1.2.3', version: '1.2.3', versionCode: 10003, notes: 'Update notes' }
    checkForUpdate.mockResolvedValue({
      version: '1.2.2',
      code: 10002,
      skippedVersion: '1.2.3',
      release: {
        tag_name: release.tag,
        draft: false,
        prerelease: false,
        body: release.notes,
        assets: [
          {
            name: 'postroom-android.apk',
            state: 'uploaded',
            label: 'versionCode=10003',
            browser_download_url:
              'https://github.com/karbowiak/Postroom/releases/download/v1.2.3/postroom-android.apk',
          },
        ],
      },
    })
    expect(await useNative().updates?.check()).toEqual({ release, skipped: true })
    expect(await useNative().updates?.install(release, progress)).toBe('browser')
    expect(listenForUpdateProgress).toHaveBeenCalledExactlyOnceWith('updateProgress', progress)
    expect(installUpdate).toHaveBeenCalledExactlyOnceWith({ tag: release.tag, versionCode: 10003 })
    expect(openExternal).toHaveBeenCalledExactlyOnceWith({
      url: 'https://github.com/karbowiak/Postroom/releases/tag/v1.2.3',
    })
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('registers the installation with Postroom and creates a desktop notification through the shell', async () => {
    desktop()
    invoke.mockResolvedValue('granted')
    const { useNative } = await import('../app/composables/useNative')
    const native = useNative()
    expect(native.platform).toBe('desktop')
    expect(native.serverAddress).toBe(location.origin)
    expect(await native.notificationPermission(true)).toBe('granted')
    await native.registerPush('account', preferences)
    expect(fetch).toHaveBeenCalledWith('/api/settings/notifications', {
      method: 'PUT',
      body: {
        transport: 'desktop',
        subscription: { installation: expect.stringMatching(/^[a-f0-9-]{36}$/) },
        ...preferences,
      },
    })
    await native.showNotification({ title: 'Postroom', body: 'New mail.', url: '/mail/12' })
    expect(invoke).toHaveBeenLastCalledWith('show_notification', {
      title: 'Postroom',
      body: 'New mail.',
      path: '/mail/12',
    })
    await native.setUnreadCount(3)
    expect(invoke).toHaveBeenLastCalledWith('set_unread_count', { count: 3 })
    expect(registerPlugin).not.toHaveBeenCalled()
  })

  it('pulls notifications from Postroom and hides previews when the device setting is off', async () => {
    desktop()
    invoke.mockResolvedValue('granted')
    fetch.mockResolvedValueOnce({
      unread: 2,
      notifications: [
        { title: 'Private sender', body: 'Private preview', url: '/mail/12', expiresAt: Date.now() + 60_000 },
      ],
    })
    const { useNative } = await import('../app/composables/useNative')
    const listener = useNative().listenForNotifications(() => ({ id: 'device', preview: false }))
    try {
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenCalledWith('show_notification', {
          title: 'Postroom',
          body: 'New mail in your Inbox.',
          path: '/mail/12',
        }),
      )
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        '/api/settings/notifications/desktop',
        expect.objectContaining({
          method: 'POST',
          body: { id: 'device', active: expect.any(Boolean) },
        }),
      )
      const response = Promise.withResolvers<unknown>()
      fetch.mockReturnValueOnce(response.promise)
      window.dispatchEvent(new Event('postroom:desktop-notification-tick'))
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
      listener.check()
      fetch.mockResolvedValueOnce({ unread: 2, notifications: [] })
      response.resolve({
        unread: 2,
        notifications: [
          {
            test: true,
            title: 'Postroom',
            body: 'Test alert',
            url: '/mail/inbox',
            expiresAt: Date.now() + 60_000,
          },
        ],
      })
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
      expect(invoke).toHaveBeenCalledWith('show_notification', {
        title: 'Postroom',
        body: 'Test alert',
        path: '/mail/inbox',
      })
    } finally {
      listener.stop()
    }
  })

  it('pulses at each crossed swipe threshold and when dispatching a mail action', async () => {
    android()
    const { useNativeMailSwipe } = await import('../app/composables/useNativeMailSwipe')
    const act = vi.fn()
    const swipe = useNativeMailSwipe(act)
    swipe.begin(touch(220), 12)
    swipe.move(touch(170))
    expect(impact).not.toHaveBeenCalled()
    swipe.move(touch(145))
    swipe.move(touch(128))
    swipe.move(touch(50))
    expect(swipe.hint.value?.action).toBe('trash')
    swipe.finish(touch(50))
    expect(act).toHaveBeenCalledExactlyOnceWith('trash', 12)
    await vi.waitFor(() => expect(impact).toHaveBeenCalledTimes(3))
    expect(swipe.suppressClick(new MouseEvent('click', { detail: 1, cancelable: true }), 12)).toBe(true)
    swipe.begin(touch(220), 12)
    swipe.move(touch(215, 70))
    swipe.finish(touch(130, 110))
    expect(act).toHaveBeenCalledTimes(1)
  })
})

it('keeps shell imports and platform checks inside the native layer', () => {
  const sources = ['app', 'server', 'shared']
    .flatMap(directory => globSync(`${directory}/**/*.{ts,js,vue,mjs}`))
    .filter(path => !path.startsWith('app/utils/native/'))
  expect(sources.length).toBeGreaterThan(100)
  expect(
    sources.filter(path =>
      /@(?:capacitor|tauri-apps)\/|\b(?:Capacitor|__TAURI_INTERNALS__|postroomDesktop)\b/.test(
        readFileSync(path, 'utf8'),
      ),
    ),
  ).toEqual([])
})
