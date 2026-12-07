import {
  desktopTitleBar,
  hasAndroidEdgeSwipe,
  hasAndroidServerSettings,
  hasAndroidUpdates,
  nativePlatform,
} from '../utils/native/platform'
import type { DeliverySettings, LocalNotification, Preferences, PushRoute } from '../utils/native/device'
import type { ResizeEdge } from '../utils/native/desktop'
import type { AndroidRelease, UpdateProgress } from '../utils/native/update-release'
import { webNotifications } from '../utils/native/web'
import { nativeBrowserLink } from '../utils/native/external-links'

export function useNativeUpdateRequest() {
  return useState('native-update-request', () => 0)
}

export function useNative() {
  const platform = nativePlatform()
  const titleBar = desktopTitleBar()
  const loadNotifications = async () => {
    if (platform === 'android') return (await import('../utils/native/android')).androidNotifications
    if (platform === 'desktop') return (await import('../utils/native/desktop')).desktopNotifications
    return webNotifications
  }

  async function openExternal(href: string) {
    if (typeof window === 'undefined') return
    let url: URL
    try {
      url = new URL(href, window.location.href)
    } catch {
      return
    }
    if (url.username || url.password || !['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol)) return
    if (platform === 'desktop') {
      return (await import('../utils/native/desktop')).desktopShell.openExternal(url)
    }
    if (platform === 'android') {
      return (await import('../utils/native/android')).androidShell.openExternal(url)
    }
    window.open(url.href, '_blank', 'noopener,noreferrer')
  }

  function listenForExternalLinks(onError: () => void) {
    if (platform === 'web') return
    function activate(event: MouseEvent) {
      const url = nativeBrowserLink(event)
      if (!url) return
      event.preventDefault()
      void openExternal(url).catch(onError)
    }
    document.addEventListener('click', activate)
    document.addEventListener('auxclick', activate)
    return () => {
      document.removeEventListener('click', activate)
      document.removeEventListener('auxclick', activate)
    }
  }

  const desktopWindow = async () => (await import('../utils/native/desktop')).desktopWindow
  const desktopWindowControls = {
    minimize: async () => (await desktopWindow()).minimize(),
    toggleMaximize: async () => (await desktopWindow()).toggleMaximize(),
    close: async () => (await desktopWindow()).close(),
    isMaximized: async () => (await desktopWindow()).isMaximized(),
    isFullscreen: async () => (await desktopWindow()).isFullscreen(),
    startResizing: async (edge: ResizeEdge) => (await desktopWindow()).startResizing(edge),
  }

  return {
    platform,
    touchMailSwipe: platform === 'android',
    refreshPermissionOnFocus: platform !== 'web',
    refreshSessionInBackground: platform === 'desktop',
    serverAddress: platform === 'web' ? null : window.location.origin,
    canChangeServerFromWorkspace: hasAndroidServerSettings(),
    titleBar,
    windowControls: titleBar ? desktopWindowControls : null,
    /** Starting in the background at login, in the desktop app only. */
    startAtLogin:
      platform === 'desktop'
        ? {
            get: async () => (await import('../utils/native/desktop')).desktopShell.startAtLogin(),
            set: async (enabled: boolean) =>
              (await import('../utils/native/desktop')).desktopShell.setStartAtLogin(enabled),
          }
        : null,
    updates: hasAndroidUpdates()
      ? {
          async check() {
            return (await import('../utils/native/android-updates')).androidUpdates.check()
          },
          async skip(release: AndroidRelease) {
            return (await import('../utils/native/android-updates')).androidUpdates.skip(release)
          },
          async install(release: AndroidRelease, onProgress: (progress: UpdateProgress) => void) {
            return (await import('../utils/native/android-updates')).androidUpdates.install(
              release,
              onProgress,
              openExternal,
            )
          },
        }
      : null,
    async changeServer() {
      if (hasAndroidServerSettings()) {
        return (await import('../utils/native/android')).androidShell.changeServer()
      }
    },
    /** Android: lets the menu's edge swipe take the left edge from the system back gesture. */
    setEdgeSwipe(enabled: boolean) {
      if (!hasAndroidEdgeSwipe()) return
      void import('../utils/native/android')
        .then(module => module.androidShell.setEdgeSwipe(enabled))
        .catch(() => {})
    },
    lightImpact() {
      if (platform === 'android') {
        return import('../utils/native/android')
          .then(module => module.androidShell.lightImpact())
          .catch(() => {})
      }
    },
    openExternal,
    listenForExternalLinks,
    openMailLinksInSystemBrowser: platform !== 'web',
    async setUnreadCount(count: number) {
      const unread = Math.max(0, Math.min(0xffffffff, Math.trunc(count))) || 0
      if (platform === 'desktop') {
        return (await import('../utils/native/desktop')).desktopShell.setUnreadCount(unread)
      }
      if (platform === 'web' && typeof navigator !== 'undefined') {
        if (unread) await navigator.setAppBadge?.(unread)
        else await navigator.clearAppBadge?.()
      }
    },
    async readPush(accountId: string) {
      return (await loadNotifications()).read(accountId)
    },
    notificationPermission(request = false) {
      // Start the web permission request inside the click gesture.
      if (platform === 'web') return webNotifications.permission(request)
      return loadNotifications().then(device => device.permission(request))
    },
    async registerPush(accountId: string, preferences: Preferences, route?: PushRoute) {
      return (await loadNotifications()).register(accountId, preferences, route)
    },
    async savePush(accountId: string, preferences: Preferences) {
      return (await loadNotifications()).save(accountId, preferences)
    },
    async clearPush(accountId: string) {
      return (await loadNotifications()).clear(accountId)
    },
    async showNotification(notification: LocalNotification) {
      return (await loadNotifications()).display(notification)
    },
    async testPush(id: string) {
      return (await loadNotifications()).test(id)
    },
    listenForNotifications(settings: () => DeliverySettings) {
      let disposed = false
      let listener:
        ReturnType<typeof import('../utils/native/desktop').listenForDesktopNotifications> | undefined
      if (platform === 'desktop') {
        void import('../utils/native/desktop').then(module => {
          if (!disposed) listener = module.desktopShell.listenForNotifications(settings)
        })
      }
      return {
        check: () => listener?.check(),
        stop() {
          disposed = true
          listener?.stop()
        },
      }
    },
  }
}
