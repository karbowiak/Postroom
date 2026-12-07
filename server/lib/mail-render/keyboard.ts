import { nativeMailLinksFragment } from '../../../shared/mail-links'

// Fixed, self-contained code: no email content is interpolated into this script.
// The renderer hashes these exact bytes and adds the script only after sanitization.
export const mailKeyboardBridge = `(() => {
  const script = document.currentScript;
  const token = script.getAttribute('data-postroom-shortcuts');
  const origin = script.getAttribute('data-postroom-origin');
  // Remove both before any mail CSS exists: after consent, attribute selectors in remote CSS
  // could otherwise read the private Postroom origin one character at a time.
  script.removeAttribute('data-postroom-shortcuts');
  script.removeAttribute('data-postroom-origin');
  if (!token || !origin) return;
  const send = window.parent.postMessage.bind(window.parent);
  const nativeLinks = location.hash === ${JSON.stringify(nativeMailLinksFragment)};
  function followLink(event) {
    if (!event.isTrusted || event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return;
    const anchor = event.target instanceof Element && event.target.closest('a[href]');
    if (!anchor) return;
    const url = new URL(anchor.href);
    if (!nativeLinks && url.protocol !== 'mailto:') return;
    event.preventDefault();
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'mailto:') return;
    send({ type: 'postroom:mail-link', token, href: url.href }, origin);
  }
  // Report the content height so the reader can size the frame and scroll as one page.
  let reported = 0;
  function reportHeight() {
    const body = document.body;
    const height = Math.ceil(Math.max(document.documentElement.scrollHeight, body ? body.scrollHeight : 0));
    if (height === reported) return;
    reported = height;
    // The reader sizes the frame to this height (up to 40000 px), so the frame itself never scrolls;
    // a rounding pixel would otherwise draw a second scrollbar beside the reader's.
    document.documentElement.style.overflowY = height <= 40000 ? 'hidden' : '';
    send({ type: 'postroom:mail-height', token, height }, origin);
  }
  const sizes = new ResizeObserver(reportHeight);
  sizes.observe(document.documentElement);
  if (document.body) sizes.observe(document.body);
  window.addEventListener('load', reportHeight);
  window.addEventListener('click', followLink);
  window.addEventListener('auxclick', followLink);
  window.addEventListener('keydown', event => {
    if (!event.isTrusted || event.defaultPrevented || event.isComposing || event.repeat ||
        event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target instanceof Element && event.target.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (key !== 'Escape' && key !== 'j' && key !== 'k') return;
    if (key === 'Escape' && event.shiftKey) return;
    event.preventDefault();
    send({ type: 'postroom:mail-shortcut', token, key }, origin);
  });
})();`
