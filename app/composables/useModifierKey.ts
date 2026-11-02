const apple = /Mac|iPhone|iPad/

/**
 * The shortcut modifier to show: ⌘ on Apple devices, Ctrl elsewhere. The server reads it from the
 * request's user agent, so shortcut hints render at their final width.
 */
export function useModifierKey() {
  const headers = useRequestHeaders(['user-agent'])
  return useState('modifier-key', () =>
    apple.test(import.meta.server ? headers['user-agent'] || '' : navigator.platform) ? '⌘' : 'Ctrl',
  )
}
