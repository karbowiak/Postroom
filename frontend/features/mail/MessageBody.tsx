import { cleanup, computed, effect, Image, openUrl, platform, signal, untracked, View, WebView } from 'nsh'
import type { PressEvent, WebViewRef } from 'nsh/types'
import { Text } from '../../ui/text'
import { TextView } from 'nsh/base'
import type { TextViewDocument, TextViewInline } from 'nsh/base'
import { mailLinkUrl, mailTextSegments, mailtoDraft } from '../../data/mail'
import type { MailMessage } from '../../data/mail'
import { useWorkspace } from '../../state/workspace'
import { useComposer } from '../../state/composer'
import { lookClass } from '../../ui/look'
import { readingStyle } from '../../ui/fonts'
import { scrollSwipes } from '../../shell/swipe'

/**
 * Follows a link in a message, as the reference's MailMessageBody does: a mailto link starts a new
 * message to its addresses, an http(s) link opens outside the app. Other schemes do nothing.
 */
export function useMailLinks() {
  const { toasts } = useWorkspace()
  const composer = useComposer()
  return (href: string) => {
    const draft = mailtoDraft(href)
    if (draft) { composer.open('new', undefined, { to: draft.to, subject: draft.subject || undefined }); return }
    if (!mailLinkUrl(href) || href.startsWith('#')) return
    void openUrl(href).then(result => {
      if (!result.opened) toasts.notify({ title: 'Could not open the link', description: href, tone: 'error' })
    }, () => toasts.notify({ title: 'Could not open the link', description: href, tone: 'error' }))
  }
}

/**
 * A message body. Plain text is the baseline and the fallback; it goes through TextView as blocks
 * (textDocument) so its http(s) and mailto links are links. An HTML body goes through TextView, which draws native text and leaves out
 * scripts, styles, forms and hidden elements. Links are reported and followed by useMailLinks.
 * Remote images become placeholders unless the reader allowed remote content (`remote`). Against the
 * backend a browser engine lays the HTML out instead: the backend's frame on the web (MailFrame), its
 * document in the app's own web view on a native host (MailDocument).
 */
export function MessageBody(props: { message: MailMessage; html?: string | null; remote?: boolean; onQuotes?: (tops: number[]) => void }) {
  const { mail } = useWorkspace()
  const follow = useMailLinks()
  // Components run once: the choice sits in a JSX expression so it follows `html` as it loads.
  const html = (remote: boolean) => <TextView testID="message-html" html={props.html} selectable links="report" onLinkPress={event => follow(event.url)}
    class={lookClass("text-lead text-foreground")}
    renderImage={remote ? undefined : image => image.src.startsWith('data:')
      // Embedded in the message (a native render's cid: parts): no network request.
      ? <Image testID="embedded-image" src={image.src} accessibilityLabel={image.alt || 'Embedded image'}
        style={{ width: image.width ?? undefined, height: image.height ?? undefined, maxWidth: '100%', objectFit: 'contain' }} />
      : <View testID="blocked-image" class={lookClass("self-start rounded-control bg-muted px-2.5 py-2")}>
        <Text class="text-small text-muted-foreground">{'Image not loaded' + (image.alt ? ': ' + image.alt : '')}</Text>
      </View>} />
  // The body's kind, computed so a refetch that keeps it does not rebuild the view (nor a frame,
  // whose single-use address would be refused). Allowing remote content rebuilds it, so its images load.
  const kind = computed(() => mail.textView() ? 'text'
    : mail.frame() ? 'frame' : mail.nativeDocument() ? 'document' : props.html ? (props.remote ? 'remote' : 'html') : 'text')
  return <>{kind() === 'frame'
    ? <MailFrame src={mail.frame()!} onQuotes={props.onQuotes} />
    : kind() === 'document'
    ? <MailDocument html={mail.nativeDocument()!} onQuotes={props.onQuotes} />
    : kind() !== 'text'
    ? (kind() === 'remote' ? html(true) : html(false))
    : <TextView testID="message-text" document={textDocument(props.message.text)} selectable links="report" onLinkPress={event => follow(event.url)}
        class="text-foreground" styles={{ root: readingStyle() }} />}</>
}

/** What the backend's frame bridge (`mail_render/bridge.js`) posts to the page. */
type FrameMessage = { type: string; token: string; height?: number; href?: string; key?: string; direction?: string; quotes?: unknown }

/**
 * An HTML message on the web in API mode: the backend's single-use frame in an iframe (nsh's web
 * WebView), so its CSP and Fetch Metadata guard apply. The frame's bridge posts to this page, signed
 * with the render's `shortcutToken`: its height (the frame grows to it, the reader scrolls), the
 * links it was pressed on (followed as in a text body; `#postroom-native-links` hands every link
 * over) and j, k and Escape, which step through the list and close the message as the keys do here.
 */
function MailFrame(props: { src: string; onQuotes?: (tops: number[]) => void }) {
  const { mail } = useWorkspace()
  // Small to start: the frame reports its document's height, which is never less than its own.
  const height = signal(80)
  const handle = useFrameMessages(height, props.onQuotes)
  // Each address loads once (its ticket is single-use); a used one waits for the new render's.
  const src = signal<string | null>(null)
  effect(() => { const next = props.src; untracked(() => { height.set(80); src.set(mail.claimFrame(next) ? next : null) }) })
  const page = framePage()
  if (page) {
    const onMessage = (event: { data: unknown }) => handle(event.data)
    page.addEventListener('message', onMessage)
    cleanup(() => page.removeEventListener('message', onMessage))
  }
  return <View testID="message-frame" class="w-full" style={{ height: height() }}>
    {src() ? <WebView src={src()! + '#postroom-native-links'} accessibilityLabel="Message" class="flex-1" scrollable={false} /> : null}
  </View>
}

/**
 * An HTML message on a native host: the backend's document for the app's own web view (the
 * system's browser engine: WebKit on Apple platforms), so mail lays out as a browser lays it out.
 * It opens no page and keeps no data (`allowNavigation` empty, `incognito`). Its bridge posts the
 * height, the links pressed, j, k and Escape, and Back and Forward (the mouse's side buttons, ⌘[ / ⌘]
 * and a touchpad swipe over the message) through `window.nsh`, as JSON signed like the frame's.
 */
function MailDocument(props: { html: string; onQuotes?: (tops: number[]) => void }) {
  const height = signal(80)
  const handle = useFrameMessages(height, props.onQuotes)
  const follow = useMailLinks()
  const receive = (event: { data: string }) => {
    let data: unknown
    try { data = JSON.parse(event.data) } catch { return }
    handle(data)
  }
  // A finger on a phone or tablet: a web view keeps every touch it gets (`scrollable={false}` only
  // stops it scrolling itself), so a drag on the message would not move the reader around it. A
  // clear layer over the page takes the touches instead: a drag scrolls the reader, header and body
  // together, and a tap follows the link under it, which the page names (`evaluate`). Only where
  // `evaluate` works, so links never stop working; and not over a document past the reader's cap,
  // which scrolls itself.
  const layered = signal(false)
  if (platform.os === 'android' || platform.os === 'ios') void WebView.evaluateAvailable().then(on => layered.set(on), () => {})
  let page: WebViewRef | undefined
  const tap = (event: PressEvent) => {
    const x = Math.round(event.position.x)
    const y = Math.round(event.position.y)
    void page?.evaluate(`(() => { const a = document.elementFromPoint(${x}, ${y})?.closest('a[href]'); return a ? a.href : null })()`)
      .then(result => { if (typeof result.value === 'string') follow(result.value) }, () => {})
  }
  return <View testID="message-document" class="w-full" style={{ height: height() }}>
    <WebView ref={ref => { page = ref }} html={props.html} incognito allowNavigation={[]} scrollable={false} accessibilityLabel="Message" class="flex-1" onMessage={receive}
      injectedJavaScriptBeforeContentLoaded={scrollSwipes() ? 'window.postroomScrollSwipes = true' : undefined} />
    {layered() && height() < MAX_DOCUMENT_HEIGHT
      ? <View testID="message-document-touch" class="absolute inset-0" onPress={tap} focusable={false} importantForAccessibility="no" /> : null}
  </View>
}

/** The tallest a message's frame or document grows; a taller page scrolls inside it. */
const MAX_DOCUMENT_HEIGHT = 40000

/**
 * Handles what a frame's or native document's bridge posts, once its token is the render's. Quotes
 * are where quoted history starts in the document, in points from its top (the reader's map).
 */
function useFrameMessages(height: { set(value: number): void }, onQuotes?: (tops: number[]) => void) {
  const { mail, history } = useWorkspace()
  const follow = useMailLinks()
  return (value: unknown) => {
    const data = value as FrameMessage | null
    const token = mail.rendered.data()?.render.shortcutToken
    if (!token || !data || typeof data !== 'object' || data.token !== token) return
    if (data.type === 'postroom:mail-height' && typeof data.height === 'number') height.set(Math.max(40, Math.min(MAX_DOCUMENT_HEIGHT, data.height)))
    else if (data.type === 'postroom:mail-link' && typeof data.href === 'string') follow(data.href)
    else if (data.type === 'postroom:mail-shortcut') {
      if (data.key === 'j') mail.step(1)
      else if (data.key === 'k') mail.step(-1)
      else if (data.key === 'Escape') mail.selected().length ? mail.selected.set([]) : mail.close()
    }
    else if (data.type === 'postroom:mail-history') {
      if (data.direction === 'back') history.back()
      else if (data.direction === 'forward') history.forward()
    }
    else if (data.type === 'postroom:mail-quotes' && Array.isArray(data.quotes)) {
      onQuotes?.(data.quotes.filter((top): top is number => typeof top === 'number' && top >= 0 && top <= 40000).slice(0, 20))
    }
  }
}

type MessageTarget = {
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

/**
 * The window a frame's `postMessage` reaches: its parent, the page. nsh's web build runs the app in
 * a same-origin child window of the page, so that is the app's parent; null outside a browser.
 */
function framePage(): MessageTarget | null {
  const own = globalThis as unknown as Partial<MessageTarget> & { parent?: Partial<MessageTarget> }
  try {
    const page = own.parent ?? own
    return typeof page.addEventListener === 'function' ? page as MessageTarget : null
  } catch {
    return null
  }
}

/**
 * A plain-text body as TextView blocks: a paragraph per blank-line break, line breaks kept, and its
 * http(s) and mailto links as links (the reference's mailBodySegments), so they read and press as links.
 */
export function textDocument(text: string): TextViewDocument {
  const inline = (part: string): TextViewInline[] => part.split('\n').flatMap((line, index) =>
    [...(index ? [{ type: 'break' } as const] : []), ...(line ? [{ type: 'text', text: line } as const] : [])])
  return {
    blocks: text.replace(/\r\n?/g, '\n').split(/\n{2,}/).filter(part => part.trim()).map(paragraph => ({
      type: 'paragraph' as const,
      content: mailTextSegments(paragraph).flatMap((segment): TextViewInline[] => segment.type === 'link'
        ? [{ type: 'link', url: segment.href, title: segment.href, content: [{ type: 'text', text: segment.text }] }]
        : inline(segment.text)),
    })),
  }
}
