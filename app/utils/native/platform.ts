export type NativePlatform = 'web' | 'android' | 'desktop'

type ShellMarkers = {
  postroomDesktop?: boolean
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

export function hasAndroidServerSettings() {
  if (nativePlatform() !== 'android') return false
  const shell = window as Window & ShellMarkers
  const bridge = shell.Capacitor?.PluginHeaders?.find(plugin => plugin.name === 'PostroomNative')
  return bridge?.methods.some(method => method.name === 'changeServer') === true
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
