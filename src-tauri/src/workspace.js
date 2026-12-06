if (window === window.top) {
  Object.defineProperty(window, 'postroomDesktop', { value: true })
  function openLink(event) {
    if (!event.isTrusted || event.defaultPrevented) return
    const anchor = event.target instanceof Element && event.target.closest('a[href]')
    if (!anchor) return
    const url = new URL(anchor.href)
    if (url.origin === location.origin || !['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol)) {
      return
    }
    event.preventDefault()
    void window.__TAURI_INTERNALS__.invoke('open_external', { url: url.href }).catch(() => {})
  }
  window.addEventListener('click', openLink)
  window.addEventListener('auxclick', openLink)
}
