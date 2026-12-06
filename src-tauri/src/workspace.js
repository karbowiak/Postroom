if (window === window.top) {
  Object.defineProperty(window, 'postroomDesktop', { value: true })
  // The page reserves room for the window buttons from this attribute before its first paint.
  const titleBar = '__POSTROOM_TITLE_BAR__'
  Object.defineProperty(window, 'postroomTitleBar', { value: titleBar })
  const markTitleBar = () => document.documentElement.setAttribute('data-title-bar', titleBar)
  if (document.documentElement) {
    markTitleBar()
  } else {
    new MutationObserver((_, observer) => {
      if (!document.documentElement) return
      markTitleBar()
      observer.disconnect()
    }).observe(document, { childList: true })
  }
  function openLink(event) {
    if (!event.isTrusted || event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return
    const anchor = event.target instanceof Element && event.target.closest('a[href]')
    if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute('download')) return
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
