(() => {
  const script = document.currentScript;
  const token = script.getAttribute("data-postroom-shortcuts");
  const origin = script.getAttribute("data-postroom-origin");
  script.removeAttribute("data-postroom-shortcuts");
  script.removeAttribute("data-postroom-origin");
  // An app's own web view posts through window.nsh; a browser frame posts to the page around it.
  const app = window.nsh && typeof window.nsh.postMessage === "function" ? window.nsh : null;
  if (!token || (!app && (!origin || window.parent === window))) return;

  const send = app
    ? (type, fields) => app.postMessage(JSON.stringify({ type, token, ...fields }))
    : (type, fields) => window.parent.postMessage({ type, token, ...fields }, origin);
  const nativeLinks = app !== null || location.hash === "#postroom-native-links";

  function followLink(event) {
    if (!event.isTrusted || event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return;
    const anchor = event.target instanceof Element && event.target.closest("a[href]");
    if (!anchor) return;
    const url = new URL(anchor.href);
    if (!nativeLinks && url.protocol !== "mailto:") return;
    if (!["http:", "https:", "mailto:"].includes(url.protocol)) return;
    event.preventDefault();
    send("postroom:mail-link", { href: url.href });
  }

  // Where quoted history starts (the earlier mail a reply carries), for the reader's map: quote
  // containers of common mail clients, and a top-bordered "From:" block as Outlook writes it.
  const QUOTES = 'blockquote[type="cite"], .gmail_quote, #divRplyFwdMsg, #appendonsend, .moz-cite-prefix';
  const FROM = /^\s*(From|Fra|Von|De|Van|Från|Da|Od|Lähettäjä)\s*:/i;
  let reportedQuotes = "";
  function reportQuotes() {
    const found = [];
    const add = element => {
      if (found.some(outer => outer.contains(element))) return;
      found.push(element);
    };
    document.querySelectorAll(QUOTES).forEach(add);
    document.querySelectorAll('div[style*="border-top"], hr').forEach(element => {
      const header = element.tagName === "HR" ? element.nextElementSibling : element;
      if (header && FROM.test((header.textContent ?? "").slice(0, 60))) add(element);
    });
    const quotes = found
      .map(element => Math.round(element.getBoundingClientRect().top + window.scrollY))
      .sort((a, b) => a - b)
      .slice(0, 20);
    const value = JSON.stringify(quotes);
    if (value === reportedQuotes) return;
    reportedQuotes = value;
    send("postroom:mail-quotes", { quotes });
  }

  // A message wider than the view (a newsletter laid out 600px wide, whose own styles for small
  // screens the sanitizer took out) is scaled down to fit, as mail apps show it, instead of running
  // off the side. Measured at its natural size each time, so it follows images and a rotated phone.
  // A table the canvas caps at the page's width grows again as the page scales, so the scale is
  // measured again until the page fits (a few steps at most).
  let scaled = false;
  function fit() {
    const root = document.documentElement;
    const body = document.body;
    if (!body) return;
    body.style.zoom = "";
    const view = root.clientWidth;
    let zoom = 1;
    for (let step = 0; step < 4 && view > 0; step++) {
      const drawn = root.scrollWidth;
      if (drawn <= view + 1) break;
      zoom *= view / drawn;
      body.style.zoom = String(zoom);
    }
    scaled = zoom < 1;
  }

  let reportedHeight = 0;
  function reportHeight() {
    fit();
    // Scaled, the body's own measures stay unscaled, and the page's never drop below the view, which
    // was sized for the unscaled body: the body's drawn box is the height that fits.
    const height = Math.ceil(scaled
      ? document.body.getBoundingClientRect().bottom - document.documentElement.getBoundingClientRect().top
      : Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0));
    if (height === reportedHeight) return;
    reportedHeight = height;
    document.documentElement.style.overflowY = height <= 40000 ? "hidden" : "";
    send("postroom:mail-height", { height });
    // A taller document moved what follows it, the quotes too.
    reportQuotes();
  }
  const sizes = new ResizeObserver(reportHeight);
  sizes.observe(document.documentElement);
  window.addEventListener("load", reportHeight);
  window.addEventListener("load", reportQuotes);
  window.addEventListener("click", followLink);
  window.addEventListener("auxclick", followLink);
  // An app's own web view keeps the pointer and keys from the app around it, so it reports Back and
  // Forward: the mouse's side buttons, ⌘[ and ⌘], and a two-finger swipe on a touchpad where the app
  // says the system swipes pages with two fingers (window.postroomScrollSwipes, set before this
  // runs). The system's own page swipe reaches the app without the page. A browser frame leaves them
  // all to the browser's own history.
  const history = direction => send("postroom:mail-history", { direction });
  if (app) {
    window.addEventListener("mouseup", event => {
      if (!event.isTrusted || (event.button !== 3 && event.button !== 4)) return;
      event.preventDefault();
      history(event.button === 3 ? "back" : "forward");
    });
    let swipeX = 0, swipeY = 0, lastWheel = 0, swiped = false;
    window.addEventListener("wheel", event => {
      if (!event.isTrusted || event.deltaMode !== 0 || window.postroomScrollSwipes !== true) return;
      if (event.timeStamp - lastWheel > 250) { swipeX = 0; swipeY = 0; swiped = false; }
      lastWheel = event.timeStamp;
      if (swiped) return;
      swipeX += event.deltaX;
      swipeY += event.deltaY;
      if (Math.abs(swipeX) < 120 || Math.abs(swipeX) < 3 * Math.abs(swipeY)) return;
      swiped = true;
      history(swipeX < 0 ? "back" : "forward");
    }, { passive: true });
  }
  window.addEventListener("keydown", event => {
    if (app && event.isTrusted && event.metaKey && !event.ctrlKey && !event.altKey &&
        (event.key === "[" || event.key === "]")) {
      event.preventDefault();
      history(event.key === "[" ? "back" : "forward");
      return;
    }
    if (!event.isTrusted || event.defaultPrevented || event.isComposing || event.repeat ||
        event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target instanceof Element && event.target.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (!["Escape", "j", "k"].includes(key) || (key === "Escape" && event.shiftKey)) return;
    event.preventDefault();
    send("postroom:mail-shortcut", { key });
  });
})();
