export type NativePlatform = 'web' | 'android' | 'desktop'
export type DesktopTitleBar = 'macos' | 'windows' | 'linux'

type ShellMarkers = {
  postroomDesktop?: boolean
  postroomTitleBar?: string
  Capacitor?: {
    getPlatform?: () => string
    isPluginAvailable?: (name: string) => boolean
    PluginHeaders?: { name: string; methods: { name: string }[] }[]
  }
}

export function detectNativePlatform(shell?: ShellMarkers): NativePlatform {
  if (shell?.postroomDesktop === true) return 'desktop'
  if (
    shell?.Capacitor?.getPlatform?.() === 'android' &&
    shell.Capacitor.isPluginAvailable?.('PostroomNative')
  ) {
    return 'android'
  }
  return 'web'
}

let platform: NativePlatform | undefined
export function nativePlatform() {
  if (typeof window === 'undefined') return 'web'
  return (platform ??= detectNativePlatform(window as Window & ShellMarkers))
}

// Shells before the integrated title bar keep native decorations and set no marker.
export function desktopTitleBar(): DesktopTitleBar | null {
  if (nativePlatform() !== 'desktop') return null
  const marker = (window as Window & ShellMarkers).postroomTitleBar
  return marker === 'macos' || marker === 'windows' || marker === 'linux' ? marker : null
}

function hasAndroidMethod(name: string) {
  if (nativePlatform() !== 'android') return false
  const shell = window as Window & ShellMarkers
  const bridge = shell.Capacitor?.PluginHeaders?.find(plugin => plugin.name === 'PostroomNative')
  return bridge?.methods.some(method => method.name === name) === true
}

export function hasAndroidServerSettings() {
  return hasAndroidMethod('changeServer')
}

/** APKs from before the edge swipe cannot exclude the left edge from the system back gesture. */
export function hasAndroidEdgeSwipe() {
  return hasAndroidMethod('setEdgeSwipe')
}

export function hasAndroidUpdates() {
  if (nativePlatform() !== 'android') return false
  const shell = window as Window & ShellMarkers
  return shell.Capacitor?.isPluginAvailable?.('PostroomUpdates') === true
}

export function notificationTarget(path?: string) {
  if (!path?.startsWith('/') || path.startsWith('//')) return undefined
  const url = new URL(path, window.location.origin)
  if (
    url.origin !== window.location.origin ||
    !/^\/(mail(?:\/inbox|\/\d+)|calendar(?:\/.*)?)$/.test(url.pathname)
  ) {
    return undefined
  }
  return url
}
