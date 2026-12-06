/** Only explicit new-tab links in the workspace are handed to the native browser. */
export function nativeBrowserLink(event: MouseEvent) {
  if (!event.isTrusted || event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return null
  const anchor = event.target instanceof Element && event.target.closest('a[href][target="_blank"]')
  if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute('download')) return null
  return /^https?:/.test(anchor.protocol) && !anchor.username && !anchor.password ? anchor.href : null
}
