// @vitest-environment happy-dom
import type { Window as TestWindow } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import MailHtmlView from '../app/components/MailHtmlView.vue'
import MailMessageHeader from '../app/components/MailMessageHeader.vue'
import { mailKeyboardBridge } from '../server/lib/mail-render/keyboard'
import { accountQueries } from './helpers/queries'

const native = vi.hoisted(() => ({ openMailLinksInSystemBrowser: false, openExternal: vi.fn() }))
vi.mock('../app/composables/useNative', () => ({ useNative: () => native }))

const Button = defineComponent({
  props: ['loading', 'disabled'],
  setup(props, { attrs, slots }) {
    return () =>
      h(
        'button',
        { ...attrs, disabled: props.disabled || props.loading, 'aria-busy': !!props.loading },
        slots.default?.(),
      )
  },
})
const Alert = defineComponent({
  props: ['description'],
  setup(props, { slots }) {
    return () => h('div', { role: 'alert' }, [props.description, slots.actions?.()])
  },
})
const TextBody = defineComponent({
  props: ['text'],
  setup(props) {
    return () => h('pre', props.text)
  },
})
const message = {
  id: 17,
  sender: 'News <news@example.test>',
  recipients: 'Reader <reader@example.test>',
  subject: 'Newsletter',
  date: '2026-10-30T12:00:00Z',
  folder: 'INBOX',
  tags: [],
  serverKeywords: [],
}
const result = (allowed = false, always = false, shortcutToken = 'a'.repeat(32)) => ({
  frameUrl: `/api/mail/17/frame?t=${allowed ? 'approved' : 'blocked'}-${shortcutToken}`,
  shortcutToken,
  externalCount: 2,
  failed: 0,
  senderAddress: 'news@example.test',
  externalAllowed: allowed,
  alwaysAllowed: always,
  senderVerified: true,
  senderNotice: null,
  replyAddresses: null,
  fallback: null as string | null,
})
let wrapper: VueWrapper | undefined
function reader() {
  const Host = defineComponent({
    setup() {
      return () =>
        h('article', [
          h(MailMessageHeader, { message }),
          h(MailHtmlView, { messageId: 17, text: 'Text fallback' }),
        ])
    },
  })
  wrapper = mount(Host, {
    attachTo: document.body,
    global: {
      plugins: accountQueries().plugins,
      stubs: { NuxtLink: true, UIcon: true, UButton: Button, UAlert: Alert, MailMessageBody: TextBody },
    },
  })
  return wrapper
}
function button(label: string) {
  const found = [...document.querySelectorAll('button')].find(item => item.textContent === label)
  expect(found, `Button ${label}`).toBeTruthy()
  return found!
}
async function click(label: string) {
  button(label).click()
  await flushPromises()
}
// Serve the synthetic frame within happy-dom, including a real frame window and load event.
const settings = (window as unknown as TestWindow).happyDOM.settings
beforeEach(() => {
  native.openMailLinksInSystemBrowser = false
  native.openExternal.mockReset().mockResolvedValue(undefined)
  settings.enableIframePageLoading = true
  settings.fetch.interceptor = {
    beforeAsyncRequest: async ({ window }) =>
      new window.Response('<p>Fixture</p>', { headers: { 'Content-Type': 'text/html' } }),
  }
})
afterEach(() => {
  settings.enableIframePageLoading = false
  settings.fetch.interceptor = null
  wrapper?.unmount()
  wrapper = undefined
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('HTML mail consent and browser isolation', () => {
  it('shows the text immediately while the formatted body loads', async () => {
    let finish!: (value: ReturnType<typeof result>) => void
    vi.stubGlobal(
      '$fetch',
      vi.fn(() => new Promise(resolve => (finish = resolve))),
    )
    const view = reader()
    expect(view.get('.safe-mail-view').attributes('aria-busy')).toBe('true')
    expect(view.get('pre').text()).toBe('Text fallback')
    expect(view.find('iframe').exists()).toBe(false)
    finish(result())
    await flushPromises()
    expect(view.find('pre').exists()).toBe(false)
    expect(view.get('iframe').attributes('title')).toBe('Formatted email')
  })

  it('places consent under the timestamp and permits the bridge without same-origin privilege', async () => {
    const fetcher = vi.fn().mockResolvedValue(result())
    vi.stubGlobal('$fetch', fetcher)
    reader()
    await flushPromises()
    const aside = document.querySelector('.reader-header-aside')!
    expect(aside.firstElementChild?.querySelector('time')).toBeTruthy()
    expect(aside.querySelector('.reader-privacy-slot .mail-privacy-notice')?.textContent).toContain(
      'External content blocked',
    )
    expect(document.querySelector('.safe-mail-view .mail-privacy-notice')).toBeNull()
    const frame = wrapper!.get('iframe')
    expect(frame.attributes('sandbox')?.split(' ')).toEqual([
      'allow-scripts',
      'allow-popups',
      'allow-popups-to-escape-sandbox',
    ])
    expect(frame.attributes('referrerpolicy')).toBe('no-referrer')
    expect(frame.attributes()).toHaveProperty('credentialless')
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      '/api/mail/17/render',
      expect.objectContaining({ method: 'POST', body: { external: 'default' }, timeout: 25_000, retry: 0 }),
    )
  })
  it('accepts only the focused frame, opaque origin, current token and allowed key payload', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(result()))
    reader()
    await flushPromises()
    const view = wrapper!.findComponent(MailHtmlView)
    const frame = wrapper!.get('iframe').element as HTMLIFrameElement
    const payload = { type: 'postroom:mail-shortcut', token: 'a'.repeat(32), key: 'j' }
    function send(data: unknown = payload, init: MessageEventInit = {}) {
      window.dispatchEvent(
        new MessageEvent('message', { origin: 'null', source: frame.contentWindow, data, ...init }),
      )
    }
    send() // A background frame must not navigate the reader.
    frame.focus()
    send(payload, { source: window })
    send(payload, { origin: window.location.origin })
    send({ ...payload, token: 'stale' })
    send({ ...payload, key: 'Delete' })
    send({ ...payload, action: 'delete' })
    for (const invalid of [null, 'j', [], { key: 'j' }]) send(invalid)
    expect(view.emitted('shortcut')).toBeUndefined()
    for (const key of ['j', 'k', 'Escape']) send({ ...payload, key })
    expect(view.emitted('shortcut')).toEqual([['j'], ['k'], ['Escape']])
    await click('Show text version')
    send()
    expect(view.emitted('shortcut')).toHaveLength(3)
  })
  it.each([false, true])('validates frame link messages before opening on native=%s', async nativeShell => {
    native.openMailLinksInSystemBrowser = nativeShell
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue(result()))
    const view = reader().findComponent(MailHtmlView)
    await flushPromises()
    const frame = view.get('iframe').element
    expect(frame.src.endsWith('#postroom-native-links')).toBe(nativeShell)
    const payload = { type: 'postroom:mail-link', token: 'a'.repeat(32), href: 'https://example.test/next' }
    function send(data: unknown = payload, init: MessageEventInit = {}) {
      window.dispatchEvent(
        new MessageEvent('message', { origin: 'null', source: frame.contentWindow, data, ...init }),
      )
    }
    send(payload, { source: window })
    send(payload, { origin: window.location.origin })
    send({ ...payload, token: 'stale' })
    send({ ...payload, extra: true })
    for (const href of [
      'javascript:alert(1)',
      'file:///tmp/file',
      'tel:+111111',
      '//example.test',
      'https://a:b@example.test',
      'https://example.test/line\nbreak',
    ]) {
      send({ ...payload, href })
    }
    expect(native.openExternal).not.toHaveBeenCalled()
    expect(view.emitted('composeLink')).toBeUndefined()
    send()
    if (nativeShell) expect(native.openExternal).toHaveBeenCalledExactlyOnceWith(payload.href)
    else expect(native.openExternal).not.toHaveBeenCalled()
    send({
      ...payload,
      href: 'mailto:dest%40example.test?cc=copy+tag%40example.test&bcc=blind%40example.test&subject=Hello%0D%0AWorld&body=One%0D%0ATwo&from=ignored',
    })
    expect(view.emitted('composeLink')).toEqual([
      [
        {
          to: 'dest@example.test',
          cc: 'copy+tag@example.test',
          bcc: 'blind@example.test',
          subject: 'Hello  World',
          text: 'One\nTwo',
        },
      ],
    ])
  })
  it('rejects queued shortcuts after a new render and removes its listener on unmount', async () => {
    vi.stubGlobal(
      '$fetch',
      vi
        .fn()
        .mockResolvedValueOnce(result())
        .mockResolvedValueOnce(result(true, false, 'b'.repeat(32))),
    )
    reader()
    await flushPromises()
    const view = wrapper!.findComponent(MailHtmlView)
    const frame = wrapper!.get('iframe').element as HTMLIFrameElement
    await click('Allow once')
    frame.focus()
    function send(token: string) {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: frame.contentWindow,
          data: { type: 'postroom:mail-shortcut', token, key: 'j' },
        }),
      )
    }
    send('a'.repeat(32))
    expect(view.emitted('shortcut')).toBeUndefined()
    send('b'.repeat(32))
    expect(view.emitted('shortcut')).toEqual([['j']])
    const remove = vi.spyOn(window, 'removeEventListener')
    wrapper!.unmount()
    wrapper = undefined
    expect(remove).toHaveBeenCalledWith('message', expect.any(Function))
    remove.mockRestore()
  })
  it('removes the token and origin from the bridge script as soon as it has read them', () => {
    // Shortcuts after the removal run in real engines in scripts/verify-mail-shortcuts.ts.
    const script = document.createElement('script')
    script.setAttribute('data-postroom-shortcuts', 'c'.repeat(32))
    script.setAttribute('data-postroom-origin', 'https://postroom.example.test')
    document.head.append(script)
    new Function('document', mailKeyboardBridge)({ currentScript: script })
    expect(script.getAttributeNames()).toEqual([])
    script.remove()
  })
  it('replaces a frame that navigated itself with the text version', async () => {
    vi.stubGlobal(
      '$fetch',
      vi
        .fn()
        .mockResolvedValueOnce(result())
        .mockResolvedValueOnce(result(true, false, 'b'.repeat(32))),
    )
    // A real navigation loads the response once.
    const settle = async () => {
      await flushPromises()
      await (window as unknown as TestWindow).happyDOM.waitUntilComplete()
    }
    const view = reader().findComponent(MailHtmlView)
    await settle()
    await click('Allow once') // A new render is a new document, not a navigation.
    await settle()
    expect(wrapper!.find('iframe').exists()).toBe(true)
    expect(view.emitted('ready')).toEqual([[17], [17]])
    wrapper!.get('iframe').element.dispatchEvent(new Event('load'))
    await flushPromises()
    expect(wrapper!.find('iframe').exists()).toBe(false)
    expect(wrapper!.get('.mail-render-note').text()).toContain('tried to open another page')
    expect(wrapper!.get('pre').text()).toBe('Text fallback')
    expect(document.querySelector('.mail-text-view-toggle')).toBeNull()
    expect(view.emitted('ready')).toHaveLength(2)
  })
  it('removes a permissive frame at once when blocking, even if the blocked render fails', async () => {
    const fetcher = vi.fn(async (path: string) => {
      if (path.endsWith('/sender-policy')) return { senderAddress: 'news@example.test', alwaysAllowed: false }
      if (fetcher.mock.calls.length > 1) throw new Error('Timeout')
      return result(true, true)
    })
    vi.stubGlobal('$fetch', fetcher)
    reader()
    await flushPromises()
    expect(wrapper!.get('iframe').attributes('src')).toContain('approved')
    await click('Block sender')
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(wrapper!.find('iframe').exists()).toBe(false)
    expect(wrapper!.get('[role=alert]').text()).toContain('text version')
    expect(wrapper!.get('pre').text()).toBe('Text fallback')
  })
  it('allows once without saving a sender grant, and blocks again on reopening', async () => {
    const fetcher = vi.fn(async (_path, options) => result(options.body.external === 'once'))
    vi.stubGlobal('$fetch', fetcher)
    reader()
    await flushPromises()
    await click('Allow once')
    expect(wrapper!.get('iframe').attributes('src')).toContain('approved')
    expect(fetcher.mock.calls.every(call => call[1].method === 'POST')).toBe(true)
    expect(document.querySelector('.safe-mail-view')?.getAttribute('aria-busy')).toBe('false')
    wrapper!.unmount()
    wrapper = undefined
    reader()
    await flushPromises()
    expect(fetcher.mock.calls.at(-1)?.[1].body).toEqual({ external: 'default' })
    expect(wrapper!.get('iframe').attributes('src')).toContain('blocked')
    await click('Show text version')
    expect(wrapper!.find('iframe').exists()).toBe(false)
    expect(wrapper!.get('pre').text()).toBe('Text fallback')
  })
  it('saves and revokes the exact sender preference, including after allowing once', async () => {
    let always = false
    const fetcher = vi.fn(async (path, options) => {
      if (path.endsWith('/sender-policy')) {
        always = options.body.allow
        return { senderAddress: 'news@example.test', alwaysAllowed: always }
      }
      return result(always || options.body.external === 'once', always)
    })
    vi.stubGlobal('$fetch', fetcher)
    reader()
    await flushPromises()
    await click('Allow once')
    await click('Always allow this sender')
    expect(fetcher).toHaveBeenLastCalledWith(
      '/api/mail/17/sender-policy',
      expect.objectContaining({ method: 'PUT', body: { allow: true }, timeout: 10_000, retry: 0 }),
    )
    wrapper!.unmount()
    wrapper = undefined
    reader()
    await flushPromises()
    expect(document.querySelector('.mail-privacy-summary')?.textContent).toContain('news@example.test')
    expect(wrapper!.get('iframe').attributes('src')).toContain('approved')
    await click('Block sender')
    expect(always).toBe(false)
    expect(wrapper!.get('iframe').attributes('src')).toContain('blocked')
    expect(button('Allow once').disabled).toBe(false)
  })
  it('shows the text version with the reason when the formatted document is too large', async () => {
    const reason = 'This message is too large to show formatted. Showing the text version.'
    vi.stubGlobal(
      '$fetch',
      vi.fn().mockResolvedValue({ ...result(), frameUrl: null, shortcutToken: null, fallback: reason }),
    )
    const view = reader().findComponent(MailHtmlView)
    await flushPromises()
    expect(wrapper!.find('iframe').exists()).toBe(false)
    expect(wrapper!.get('.mail-render-note').text()).toBe(reason)
    expect(wrapper!.get('pre').text()).toBe('Text fallback')
    expect(view.emitted('ready')).toEqual([[17]])
  })
  it.each([
    ['domain-failed', /did not authenticate the From domain/],
    ['insufficient-mail', /too little recent incoming mail/],
  ] as const)('explains a blocked grant and keeps Allow once for %s', async (senderNotice, reason) => {
    const fetcher = vi.fn(async (_path, options) => ({
      ...result(options.body.external === 'once', true),
      senderVerified: false,
      senderNotice,
    }))
    vi.stubGlobal('$fetch', fetcher)
    reader()
    await flushPromises()
    const notice = document.querySelector('.mail-privacy-notice')!
    expect(notice.textContent).toContain('External content blocked')
    expect(notice.querySelector('p')?.textContent).toMatch(reason)
    expect(button('Block sender').disabled).toBe(false)
    expect(button('Allow once').disabled).toBe(false)
    await click('Allow once')
    expect(wrapper!.get('iframe').attributes('src')).toContain('approved')
    expect(document.querySelector('.mail-privacy-summary')?.textContent).toContain(
      'External content allowed for this message',
    )
  })
  it('explains a missing trusted reporter even before the sender has a saved grant', async () => {
    vi.stubGlobal(
      '$fetch',
      vi.fn().mockResolvedValue({ ...result(), senderVerified: false, senderNotice: 'insufficient-mail' }),
    )
    reader()
    await flushPromises()
    expect(document.querySelector('.mail-privacy-notice p')?.textContent).toContain(
      'too little recent incoming mail',
    )
    expect(button('Allow once').disabled).toBe(false)
  })
  it('clears a failed Allow once spinner, preserves the blocked document and permits retry', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(result())
      .mockRejectedValueOnce(new Error('Timeout'))
      .mockResolvedValueOnce(result(true))
    vi.stubGlobal('$fetch', fetcher)
    reader()
    await flushPromises()
    await click('Allow once')
    expect(wrapper!.get('[role=alert]').text()).toContain('Try again')
    expect(wrapper!.get('iframe').attributes('src')).toContain('blocked')
    expect(button('Allow once').disabled).toBe(false)
    await click('Allow once')
    expect(wrapper!.find('[role=alert]').exists()).toBe(false)
    expect(wrapper!.get('iframe').attributes('src')).toContain('approved')
  })
})
