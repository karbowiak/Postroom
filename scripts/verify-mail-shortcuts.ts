// Real browser regression checks using the actual renderer, mail component and hotkey guards.
// No accounts, live databases, external hosts or system clipboard contents are used.
// Run: bun scripts/verify-mail-shortcuts.ts [chromium|webkit]
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { chromium, webkit } from 'playwright-core'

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
          } else if (/^\/api\/mail\/\d+\/render$/.test(path)) {
            const chunks: Buffer[] = []
            for await (const chunk of request) chunks.push(Buffer.from(chunk))
            const external = JSON.parse(Buffer.concat(chunks).toString()).external === 'once'
            const { renderDocument } = await import('../server/lib/mail-render/document')
            const result = await renderDocument(
              {
                html: `<p id="selectable">Selectable email text for copying.</p><script>window.emailScriptRan=true</script><img src="https://assets.example.test/tracking.png" onerror="window.emailHandlerRan=true">`,
                senderAddress: null,
                inlineImages: {},
                baseUrl: null,
              },
              external,
              {},
              request.headers.origin,
            )
            renders.push(result)
            response.setHeader('Content-Type', 'application/json')
            response.end(JSON.stringify({ ...result, externalAllowed: external, alwaysAllowed: false }))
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

try {
  await server.listen()
  const address = server.httpServer!.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  // Set before the renderer's lazy import. Its config never uses a live database.
  process.env.PUBLIC_URL = base.replace('127.0.0.1', 'localhost')
  process.env.DATABASE_PATH = join(directory, 'fixture.sqlite')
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
      await page.waitForFunction(() =>
        document.querySelector('iframe')!.srcdoc.includes('https://assets.example.test/'),
      )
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
      console.log(
        `${name} ${browser.version()}: Esc/J/K, copy, selection, stale messages, dialog guards and isolation passed`,
      )
    } finally {
      await browser.close()
    }
  }
} finally {
  await server.close()
  rmSync(directory, { recursive: true, force: true })
}
