import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright-core'
import type { Shot } from './screenshot-shots'

declare global {
  interface Window {
    recordCspViolation: (directive: string, source: string, disposition: string) => void
  }
}

export type Scheme = 'dark' | 'light'
export type CaptureFailure = { scenario: string; viewport: string; scheme: Scheme; error: string }
type CaptureOptions = {
  base: string
  outDir: string
  shifts: boolean
  checkCsp: boolean
  failures: CaptureFailure[]
}

type ShiftSource = { node: Node | null; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }
type LayoutShift = PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: ShiftSource[] }
/** Runs in the page: logs each layout shift not caused by input, with what moved and where. */
function logLayoutShifts() {
  const describe = (node: Node | null) => {
    if (!(node instanceof Element)) return node?.nodeName.toLowerCase() || '?'
    const classes = typeof node.className === 'string' ? node.className.trim().split(/\s+/).slice(0, 3) : []
    return [node.nodeName.toLowerCase() + (node.id ? `#${node.id}` : ''), ...classes].join('.')
  }
  const rect = (box: DOMRectReadOnly) =>
    `${Math.round(box.y)},${Math.round(box.x)} h${Math.round(box.height)}`
  new PerformanceObserver(list => {
    for (const entry of list.getEntries() as LayoutShift[]) {
      if (entry.hadRecentInput) continue
      const sources = (entry.sources || []).map(
        source => `${describe(source.node)} ${rect(source.previousRect)}→${rect(source.currentRect)}`,
      )
      console.log(`shift ${entry.value.toFixed(4)} @${Math.round(entry.startTime)}ms ${sources.join(' | ')}`)
    }
  }).observe({ type: 'layout-shift', buffered: true })
}
async function openPage(page: Page, url: string) {
  await page.goto(url, { waitUntil: 'load' })
  await page.waitForTimeout(1500)
  const notice = page.locator('.account-notice').getByRole('button', { name: 'Not now', exact: true })
  if (await notice.isVisible()) await notice.click()
}
export async function captureShot(
  browser: Browser,
  token: string,
  mailId: number,
  shot: Shot,
  viewport: string,
  size: { width: number; height: number },
  scheme: Scheme,
  { base, outDir, shifts, checkCsp, failures }: CaptureOptions,
) {
  const name = `${viewport}-${shot.page}-${scheme}`
  const reason = shot.applicable?.(viewport)
  if (reason) {
    console.log('not applicable', name, reason)
    return
  }
  const recordFailure = (kind: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    failures.push({ scenario: shot.page, viewport, scheme, error: message })
    console.log(kind, name, message)
  }
  const context = await browser.newContext({
    viewport: size,
    colorScheme: scheme,
    hasTouch: ['phone', 'narrow', 'landscape', 'foldable', 'tablet'].includes(viewport),
  })
  await context.addCookies([{ name: 'imapmcp_session', value: token, url: base }])
  const page = await context.newPage()
  if (checkCsp) {
    await page.exposeFunction(
      'recordCspViolation',
      (directive: string, source: string, disposition: string) => {
        recordFailure('securitypolicyviolation', `${disposition} ${directive} ${source}`)
      },
    )
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', event => {
        let source = event.blockedURI
        if (/^https?:|^wss?:/.test(source)) {
          const url = new URL(source)
          source = url.origin + url.pathname
        }
        window.recordCspViolation(event.effectiveDirective, source, event.disposition)
      })
    })
  }
  page.on('pageerror', error => recordFailure('pageerror', error))
  let serverRendered: ((path: string) => Promise<void>) | undefined
  if (shifts) {
    serverRendered = async path => {
      const ssr = await browser.newContext({
        viewport: size,
        colorScheme: scheme,
        javaScriptEnabled: false,
      })
      await ssr.addCookies([{ name: 'imapmcp_session', value: token, url: base }])
      const still = await ssr.newPage()
      await still.goto(base + path, { waitUntil: 'load' })
      await still.screenshot({ path: join(outDir, `${name}-ssr.png`) })
      writeFileSync(join(outDir, `${name}-ssr.html`), await still.content())
      writeFileSync(join(outDir, `${name}-ssr.txt`), await still.locator('body').innerText())
      await ssr.close()
      serverRendered = undefined
    }
    page.on('console', message => {
      const text = message.text()
      if (text.startsWith('shift ') || /hydration/i.test(text)) console.log(name, text.slice(0, 300))
    })
    await page.addInitScript(logLayoutShifts)
  }
  try {
    await shot.run({
      page,
      mailId,
      open: async path => {
        await serverRendered?.(path)
        await openPage(page, base + path)
      },
    })
  } catch (error) {
    // Keep going and capture the page as it was, so a broken step is visible.
    recordFailure('failed', error)
  }
  try {
    await page.screenshot({ path: join(outDir, `${name}.png`) })
    if (shifts) writeFileSync(join(outDir, `${name}.txt`), await page.locator('body').innerText())
  } catch (error) {
    recordFailure('failed', error)
  } finally {
    await context.close()
  }
  console.log(name)
}
