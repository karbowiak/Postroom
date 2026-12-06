// Real browser regression checks using the actual renderer, mail component and hotkey guards.
// No accounts, live databases, external hosts or system clipboard contents are used.
// Run: bun scripts/verify-mail-shortcuts.ts [chromium|webkit]
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { chromium, webkit, type Browser } from 'playwright-core'

declare global {
  interface Window {
    postroomCopyProbe: { text: string; blocked: boolean }[]
    emailScriptRan?: boolean
    emailHandlerRan?: boolean
  }
}

const directory = mkdtempSync(join(tmpdir(), 'postroom-shortcuts-'))
const root = resolve(import.meta.dirname, '..')
const entry = '/@postroom-shortcuts'
const renders: { shortcutToken: string | null }[] = []
const network: string[] = []
// Escaped, unquoted url( forms. The renderer must drop them before and after consent.
const escapedCss = `<style>.escaped{height:4px;background:u\\72l(https://assets.example.test/escaped-style.png)}</style><div class="escaped"></div><div style="height:4px;background:\\75rl(https://assets.example.test/escaped-attr.png)"></div>`
const entrySource = `
import { createApp, defineComponent, h, ref } from 'vue'
import MailHtmlView from '/app/components/MailHtmlView.vue'
import { useHotkeys } from '/app/composables/useHotkeys.ts'
const App = defineComponent({ setup() {
  const message = ref(1)
  const modal = ref(false)
  const { handleKeydown } = useHotkeys([
    { keys: 'j', handler: () => { message.value = Math.min(3, message.value + 1) } },
    { keys: 'k', handler: () => { message.value = Math.max(1, message.value - 1) } },
    { keys: 'Escape', handler: () => { message.value = 0 } },
  ])
  return () => h('main', [
    h('h1', { id: 'current' }, String(message.value)),
    h('button', { id: 'modal', onClick: () => { modal.value = !modal.value } }, 'Toggle dialog'),
    modal.value ? h('div', { role: 'dialog' }, 'Dialog open') : null,
    message.value ? h('article', [
      h('div', { id: 'mail-privacy-' + message.value }),
      h(MailHtmlView, { key: message.value, messageId: message.value, text: 'Plain fallback',
        onShortcut: key => handleKeydown(new KeyboardEvent('keydown', { key, cancelable: true })) }),
    ]) : null,
  ])
}})
window.$fetch = async (url, options) => {
  const response = await fetch(url, { method: options.method, body: JSON.stringify(options.body),
    signal: options.signal, headers: { 'Content-Type': 'application/json' } })
  if (!response.ok) throw new Error('Fixture render failed')
  return response.json()
}
const app = createApp(App)
app.component('UButton', { inheritAttrs: false, setup: (_, { attrs, slots }) =>
  () => h('button', attrs, slots.default?.()) })
app.component('UIcon', { setup: () => () => null })
app.component('UAlert', { setup: () => () => null })
app.component('MailMessageBody', { props: ['text'], setup: props => () => h('pre', props.text) })
app.mount('#app')
`

const server = await createServer({
  configFile: false,
  root,
  cacheDir: join(directory, 'vite'),
  resolve: { alias: { '~': join(root, 'app') } },
  plugins: [
    vue(),
    {
      name: 'postroom-shortcut-fixture',
      resolveId: id => (id === entry ? '\0' + entry : undefined),
      load: id => (id === '\0' + entry ? entrySource : undefined),
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          const path = request.url?.split('?')[0] || '/'
          if (path === '/') {
            response.setHeader('Content-Type', 'text/html')
            response.end(`<div id="app"></div><script type="module" src="${entry}"></script>`)
          } else if (path === '/csp-probe') {
            response.setHeader('Content-Type', 'text/html')
            response.end('<!doctype html><title>CSP probe</title>')
          } else if (/^\/api\/mail\/\d+\/render$/.test(path)) {
            const chunks: Buffer[] = []
            for await (const chunk of request) chunks.push(Buffer.from(chunk))
            const external = JSON.parse(Buffer.concat(chunks).toString()).external === 'once'
            const { renderDocument } = await import('../server/lib/mail-render/document')
            const result = await renderDocument(
              {
                html: `<p id="selectable">Selectable email text for copying.</p><script>window.emailScriptRan=true</script><img src="https://assets.example.test/tracking.png" onerror="window.emailHandlerRan=true">${escapedCss}`,
                inlineImages: {},
                baseUrl: null,
              },
              external,
              {},
              request.headers.origin,
            )
            renders.push(result)
            response.setHeader('Content-Type', 'application/json')
            const { document, ...metadata } = result
            assert.ok(document)
            const { issueFrame } = await import('../server/lib/mail-render/frame-delivery')
            const frameUrl = issueFrame({
              document,
              external,
              accountId: 'fixture',
              sessionHash: 'fixture',
              messageId: Number(path.split('/')[3]),
            })
            response.end(
              JSON.stringify({ ...metadata, frameUrl, externalAllowed: external, alwaysAllowed: false }),
            )
          } else if (path.endsWith('/frame')) {
            const url = new URL(request.url!, 'http://fixture.test')
            const { takeFrame, frameHeaders } = await import('../server/lib/mail-render/frame-delivery')
            const frame = takeFrame(url.searchParams.get('t'), Number(path.split('/')[3]))
            if (frame) {
              response.writeHead(200, frameHeaders(frame.external))
              response.end(frame.document)
            } else {
              response.writeHead(404).end()
            }
          } else {
            if (path === '/blocked-fetch') network.push(path)
            next()
          }
        })
      },
    },
  ],
  server: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
})

/**
 * The frame policy is the second layer behind the CSS rewriter. Feed the browser an escaped,
 * unquoted url( directly, with no sanitizer: without the policy the browser requests it (CSS
 * Syntax decodes escapes before it compares with url), and with the policy it does not.
 */
async function frameBackstop(browser: Browser, base: string) {
  const { frameCsp } = await import('../server/lib/mail-render/document')
  const page = await browser.newPage()
  try {
    const requested: string[] = []
    await page.route('**/*', route => {
      const url = route.request().url()
      if (url.startsWith(base + '/')) return route.continue()
      requested.push(url)
      return route.abort()
    })
    await page.goto(base + '/csp-probe')
    const body = (host: string) =>
      `<style>.a{height:8px;background:u\\72l(https://${host}/a.png)}</style><div class="a"></div><div style="height:8px;background:\\75rl(https://${host}/b.png)"></div>`
    const load = (srcdoc: string) =>
      page.evaluate(
        srcdoc =>
          new Promise<void>(resolve => {
            const frame = document.createElement('iframe')
            frame.setAttribute('sandbox', '')
            frame.onload = () => setTimeout(resolve, 500)
            frame.srcdoc = srcdoc
            document.body.append(frame)
          }),
        srcdoc,
      )
    await load(`<!doctype html><html><head></head><body>${body('unprotected.example.test')}</body></html>`)
    await load(
      `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${frameCsp(false)}"></head><body>${body('protected.example.test')}</body></html>`,
    )
    const unprotected = requested.filter(url => url.includes('unprotected.example.test')).length
    assert.ok(unprotected > 0, 'the browser should treat an escaped url( as a url')
    assert.deepEqual(
      requested.filter(url => url.includes('protected.example.test') && !url.includes('unprotected')),
      [],
    )
    return { unprotected }
  } finally {
    await page.close()
  }
}

try {
  await server.listen()
  const address = server.httpServer!.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  // Set before the renderer's lazy import. Its config never uses a live database.
  process.env.PUBLIC_URL = base.replace('127.0.0.1', 'localhost')
  process.env.SYNC_ON_START = 'false'
  const requested = process.argv[2]
  assert.ok(!requested || requested === 'chromium' || requested === 'webkit', 'Unknown browser')
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    if (requested && requested !== name) continue
    const browser = await engine.launch({ headless: true })
    try {
      const page = await browser.newPage()
      const errors: string[] = []
      const remote: string[] = []
      page.on('pageerror', error => errors.push(error.stack || error.message))
      await page.route('**/*', async route => {
        if (
          !route
            .request()
            .url()
            .startsWith(base + '/')
        ) {
          remote.push(route.request().url())
          return route.abort()
        }
        return route.continue()
      })
      await page.goto(base)
      const text = () => page.frameLocator('iframe').locator('#selectable')
      const current = () => page.locator('#current').textContent()
      await text().dblclick({ position: { x: 30, y: 8 } })
      const frame = page.frames().find(frame => frame.parentFrame() === page.mainFrame())!
      const selection = await frame.evaluate(() => getSelection()!.toString())
      assert.ok(selection)
      assert.ok(!(await page.locator('iframe').getAttribute('sandbox'))!.includes('allow-same-origin'))
      await page.screenshot({ path: join(tmpdir(), `postroom-mail-shortcuts-${name}.png`) })
      // Observe native copying, then suppress the test's clipboard write.
      await frame.evaluate(() => {
        window.postroomCopyProbe = []
        addEventListener('copy', event => {
          window.postroomCopyProbe.push({ text: getSelection()!.toString(), blocked: event.defaultPrevented })
          event.preventDefault()
        })
      })
      await page.mouse.move(1000, 500) // Selection/copy must survive leaving the frame.
      await page.keyboard.press('Meta+c')
      await page.keyboard.press('Control+c')
      await page.keyboard.press('Meta+j')
      await page.keyboard.press('Control+k')
      assert.equal(await current(), '1')
      assert.equal(await frame.evaluate(() => getSelection()!.toString()), selection)
      const copies = await frame.evaluate(() => window.postroomCopyProbe)
      assert.ok(copies.length >= 1)
      assert.ok(copies.every(copy => copy.text === selection && !copy.blocked))
      const isolation = await frame.evaluate(async base => {
        let parentBlocked = false
        let storageBlocked = false
        let fetchBlocked = false
        try {
          void parent.document
        } catch {
          parentBlocked = true
        }
        try {
          void localStorage.length
        } catch {
          storageBlocked = true
        }
        try {
          await fetch(base + '/blocked-fetch')
        } catch {
          fetchBlocked = true
        }
        // DevTools injects this probe; scripts it appends must still obey CSP.
        const script = document.createElement('script')
        script.textContent = 'window.emailScriptRan=true'
        document.body.append(script)
        const image = document.createElement('img')
        image.setAttribute('onerror', 'window.emailHandlerRan=true')
        image.src = 'data:image/png;base64,invalid'
        document.body.append(image)
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))
        await new Promise(resolve => setTimeout(resolve, 100))
        return {
          parentBlocked,
          storageBlocked,
          fetchBlocked,
          scriptRan: !!window.emailScriptRan,
          handlerRan: !!window.emailHandlerRan,
        }
      }, base)
      assert.deepEqual(isolation, {
        parentBlocked: true,
        storageBlocked: true,
        fetchBlocked: true,
        scriptRan: false,
        handlerRan: false,
      })
      assert.equal(await current(), '1') // Synthetic keyboard events are ignored.
      assert.deepEqual(remote, []) // Consent has not been granted.
      const staleToken = renders.at(-1)!.shortcutToken
      await page.getByRole('button', { name: 'Allow once', exact: true }).click()
      await page
        .frameLocator('iframe')
        .locator('img[src="https://assets.example.test/tracking.png"]')
        .waitFor({ state: 'attached' })
      await text().click()
      const activeFrame = page.frames().find(frame => frame.parentFrame() === page.mainFrame())!
      await activeFrame.evaluate(
        ({ base, token }) => {
          parent.postMessage({ type: 'postroom:mail-shortcut', token, key: 'j' }, base)
        },
        { base, token: staleToken },
      )
      await page.waitForTimeout(50)
      assert.equal(await current(), '1')
      await page.locator('#modal').click()
      await text().click()
      await page.keyboard.press('j')
      await page.keyboard.press('Escape')
      await page.waitForTimeout(50)
      assert.equal(await current(), '1') // The regular hotkey dialog guard still applies.
      await page.locator('#modal').click()
      await text().click()
      await page.keyboard.press('j')
      await page.waitForFunction(() => document.querySelector('#current')!.textContent === '2')
      await text().click()
      await page.keyboard.press('k')
      await page.waitForFunction(() => document.querySelector('#current')!.textContent === '1')
      await text().click()
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => document.querySelector('#current')!.textContent === '0')
      assert.equal(await page.locator('iframe').count(), 0)
      assert.deepEqual(errors, [])
      assert.deepEqual(network, [])
      // Consent loaded the ordinary image; the escaped references never reached the browser.
      // (The earlier deepEqual narrowed remote to an empty tuple; the route has added to it since.)
      const loaded: string[] = remote.slice()
      assert.ok(loaded.some(url => url.includes('/tracking.png')))
      assert.ok(!loaded.some(url => url.includes('escaped')), loaded.join(', '))
      // A fresh reader: the bridge has removed its attributes, and a self-navigation replaces the frame.
      await page.goto(base)
      await text().waitFor()
      const fresh = page.frames().find(frame => frame.parentFrame() === page.mainFrame())!
      await fresh.waitForLoadState('load')
      assert.deepEqual(await fresh.evaluate(() => document.querySelector('script')!.getAttributeNames()), [])
      await fresh.evaluate(() => {
        location.href = 'about:blank'
      })
      await page.waitForFunction(
        () =>
          !document.querySelector('iframe') &&
          [...document.querySelectorAll('.mail-render-note')].some(note =>
            note.textContent?.includes('tried to open'),
          ),
      )
      const backstop = await frameBackstop(browser, base)
      console.log(
        `${name} ${browser.version()}: Esc/J/K, copy, selection, stale messages, dialog guards, isolation, bridge attribute removal and the navigation guard passed; escaped url( loads without the frame policy (${backstop.unprotected} requests) and is blocked with it`,
      )
    } finally {
      await browser.close()
    }
  }
} finally {
  await server.close()
  rmSync(directory, { recursive: true, force: true })
}
