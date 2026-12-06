import { testMailAccountId } from '../tests/helpers/accounts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { Account } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { simpleParser } from 'mailparser'
import { cacheParsedMail } from '../server/lib/mail-render/cache'
import { chromium, webkit } from 'playwright-core'
import { privateRobots } from '../shared/page-metadata'
import { Window } from 'happy-dom'
import {
  verificationBaseUrl,
  verificationRequest,
  withVerificationContext,
  type VerificationContext,
} from './lib/verification-context'

// Synthetic tenants only: no real sender grants, IMAP writes or external assets.
const base = verificationBaseUrl()
const tokens = new Map<string, string>()
const messageIds = new Map<string, number>()
// Synthetic Inbox history for a reporting or a silent receiving server.
async function add(context: VerificationContext, label: string, authentication: string[], reporting = true) {
  const account = await context.createAccount(`render-${label}`, { password: 'fixture' })
  tokens.set(account.id, (await context.issueSession(account, 60_000)).token)
  await withAccount(account.id, async () => {
    const mailbox = Number(
      (
        await db()
          .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox')")
          .run(await testMailAccountId())
      ).lastInsertRowid,
    )
    for (let uid = 2; uid <= 7; uid++) {
      const { lastInsertRowid } = await db()
        .prepare(
          "INSERT INTO messages(mailbox_id,uid,date,content_hash,indexed_at) VALUES(?,?,'now',?,'now')",
        )
        .run(mailbox, uid, hash(`${label}-${uid}`))
      const header = reporting ? 'Authentication-Results: mx.receiver.test; none\r\n' : ''
      await cacheParsedMail(
        lastInsertRowid,
        await simpleParser(`${header}From: news@sender${uid}.test\r\n\r\nHello`),
      )
    }
    const message = await db()
      .prepare(
        "INSERT INTO messages(mailbox_id,uid,subject,date,text,content_hash,indexed_at) VALUES(?,1,?,'now','Plain original',?,'now')",
      )
      .run(mailbox, label, hash(label))
    messageIds.set(account.id, message.lastInsertRowid)
    const parsed = await simpleParser(
      `${authentication.map(header => `Authentication-Results: ${header}\r\n`).join('')}From: "Trusted looking name" <news@example.test>\r\nMIME-Version: 1.0\r\nContent-Type: text/html\r\n\r\n<table><tr><td>${label} private content<img src="https://assets.example.test/image.png"></td></tr></table><script>parent.document.cookie</script>`,
      { skipImageLinks: true, skipTextToHtml: true },
    )
    await cacheParsedMail(message.lastInsertRowid, parsed)
  })
  return account
}
async function request(
  account: Account | undefined,
  path: string,
  method = 'POST',
  body: unknown = {},
  origin = base,
) {
  return await verificationRequest(
    base,
    account ? path.replace(/\/mail\/1(?=\/|$)/, '/mail/' + messageIds.get(account.id)) : path,
    {
      cookie: account ? `imapmcp_session=${tokens.get(account.id)}` : undefined,
      method,
      origin,
      body: method === 'GET' ? undefined : body,
      timeoutMs: 30_000,
    },
  )
}
type RenderResponse = {
  frameUrl: string
  externalAllowed: boolean
  alwaysAllowed: boolean
  senderVerified: boolean
  trustedReporter: string | null
}
async function ok<T = RenderResponse>(account: Account, path: string, method = 'POST', body: unknown = {}) {
  const response = await request(account, path, method, body)
  assert.equal(response.status, 200, path)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  return response.json() as Promise<T>
}
function assertBridge(html: string) {
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
  assert.equal(scripts.length, 1)
  const source = scripts[0]![1]!
  const hash = createHash('sha256').update(source).digest('base64')
  assert.ok(html.includes(`script-src &#39;sha256-${hash}&#39;; script-src-attr &#39;none&#39;`))
  assert.ok(source.includes('postroom:mail-shortcut'))
  assert.ok(source.includes('--postroom-canvas'))
  return source
}
async function assertHeaderMatrix(account: Account) {
  const cases = [
    ['/mail/inbox', 'private, no-store', null],
    ['/api/auth/session', 'no-store', 'same-origin'],
    ['/.well-known/oauth-authorization-server', 'no-store', null],
    ['/icons/postroom.svg', null, null],
    ['/notifications-sw.js', 'no-cache', null],
  ] as const
  let previousNonce: string | undefined
  for (const [path, cache, corp] of cases) {
    const response = await request(account, path, 'GET')
    assert.equal(response.status, 200, path)
    assert.equal(response.headers.get('x-frame-options'), 'DENY', path)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path)
    assert.equal(response.headers.get('x-robots-tag'), privateRobots, path)
    assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin', path)
    assert.equal(response.headers.get('cross-origin-resource-policy'), corp, path)
    assert.equal(
      response.headers.get('strict-transport-security'),
      base.startsWith('https:') ? 'max-age=31536000' : null,
      path,
    )
    assert.match(response.headers.get('permissions-policy')!, /publickey-credentials-get=\(self\)/)
    assert.match(response.headers.get('permissions-policy')!, /clipboard-write=\(self\)/)
    if (cache) assert.equal(response.headers.get('cache-control'), cache, path)
    else assert.doesNotMatch(response.headers.get('cache-control') || '', /private|no-store/)
    if (path === '/notifications-sw.js') assert.equal(response.headers.get('service-worker-allowed'), '/')
    if (path !== '/mail/inbox') {
      assert.equal(response.headers.get('content-security-policy-report-only'), null, path)
      continue
    }
    const csp = response.headers.get('content-security-policy-report-only')!
    previousNonce = /script-src 'nonce-([^']+)' 'strict-dynamic'/.exec(csp)?.[1]
    assert.ok(previousNonce)
    const html = await response.text()
    for (const [tag] of html.matchAll(/<script(?=[\s>])[^>]*>/gi)) {
      if (!tag.includes('application/json')) assert.ok(tag.includes(`nonce="${previousNonce}"`), tag)
    }
  }
  const repeat = await request(account, '/mail/inbox', 'GET')
  const repeatPolicy = repeat.headers.get('content-security-policy-report-only')!
  const nextNonce = /script-src 'nonce-([^']+)' 'strict-dynamic'/.exec(repeatPolicy)?.[1]
  assert.ok(nextNonce && nextNonce !== previousNonce)
  for (const directive of [
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "frame-src 'self'",
    "font-src 'self'",
    `connect-src 'self' ${base.replace(/^http/, 'ws')}`,
  ]) {
    assert.ok(repeatPolicy.split('; ').includes(directive), directive)
  }
  const login = await request(undefined, '/login', 'GET')
  const loginPolicy = login.headers.get('content-security-policy-report-only')
  assert.ok(loginPolicy && !loginPolicy.includes(previousNonce!))
  const redirect = await fetch(base + '/mail/inbox', { redirect: 'manual' })
  assert.equal(redirect.status, 302)
  assert.ok(redirect.headers.get('content-security-policy-report-only'))
  const rejected = await request(undefined, '/api/mail', 'GET')
  assert.equal(rejected.status, 401)
  assert.equal(rejected.headers.get('x-robots-tag'), privateRobots)
}

async function assertBrowserDelivery(account: Account) {
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    const browser = await engine.launch()
    try {
      const page = await browser.newPage()
      const violations: string[] = []
      const remote = 'https://assets.example.test/image.png'
      let remoteRequests = 0
      await page.route(remote, route => {
        remoteRequests++
        return route.abort()
      })
      // Playwright fulfills the test document in memory. Chromium otherwise treats its loopback
      // WebSockets as public-to-local network requests, unlike a real response from this server.
      if (name === 'chromium') {
        await page.context().grantPermissions(['local-network-access'], { origin: base })
      }
      page.on('console', message => {
        if (message.text().startsWith('CSP verification ')) violations.push(message.text())
      })
      await page.addInitScript(() =>
        document.addEventListener('securitypolicyviolation', event => {
          console.info(
            'CSP verification',
            event.disposition,
            event.effectiveDirective,
            event.blockedURI.split('?')[0],
          )
        }),
      )
      await page
        .context()
        .addCookies([{ name: 'imapmcp_session', value: tokens.get(account.id)!, url: base }])
      const result = await ok(account, '/api/mail/1/render')
      await page.goto(base + result.frameUrl)
      assert.equal(await page.evaluate(() => self.origin), 'null', name)
      assert.equal(await page.locator('td').first().textContent(), 'alice private content')
      // Exercise hydration and frame navigation with the proposed parent policy enforced in the browser.
      await page.route(base + '/mail/**', async route => {
        if (!route.request().isNavigationRequest()) return route.continue()
        const res = await route.fetch()
        const policy = res.headers()['content-security-policy-report-only']
        assert.ok(policy)
        await route.fulfill({
          response: res,
          headers: { ...res.headers(), 'content-security-policy': policy },
        })
      })
      await page.goto(base + '/mail/' + messageIds.get(account.id))
      const cell = page.frameLocator('iframe[title="Formatted email"]').locator('td')
      await cell.waitFor()
      assert.equal(await cell.first().textContent(), 'alice private content')
      await page.getByRole('button', { name: 'Show text version' }).click()
      await page.getByRole('button', { name: 'Show formatted email' }).click()
      await cell.waitFor()
      assert.equal(await cell.first().textContent(), 'alice private content')
      assert.equal(remoteRequests, 0)
      await Promise.all([
        page.waitForRequest(remote),
        page.getByRole('button', { name: 'Allow once', exact: true }).click(),
      ])
      await cell.click()
      await page.keyboard.press('Escape')
      await page.locator('iframe[title="Formatted email"]').waitFor({ state: 'detached' })
      assert.deepEqual(violations, [], name)
      console.log(
        name,
        browser.version(),
        'opaque origin, enforced parent policy, text toggle, remote consent and Escape passed',
      )
    } finally {
      await browser.close()
    }
  }
}
async function assertReadability(source: string) {
  // Exercise the exact Nitro-emitted script, whose compiler may format the
  // serialized function differently from the CLI. No email resources are loaded.
  const browser = new Window()
  const document = browser.document
  const frames: ((timestamp: number) => void)[] = []
  browser.requestAnimationFrame = callback => {
    frames.push(callback)
    return {} as ReturnType<typeof browser.requestAnimationFrame>
  }
  document.documentElement.style.cssText =
    '--postroom-canvas:#121212;--postroom-ink:#eff0f1;--postroom-link:#93bbff;background-color:#121212'
  document.body.innerHTML = '<p id="contrast" style="color:#000;background:transparent">Read this chapter</p>'
  const script = document.createElement('script')
  script.setAttribute('data-postroom-shortcuts', 'a'.repeat(32))
  script.setAttribute('data-postroom-origin', base)
  Object.defineProperty(document, 'currentScript', { value: script })
  try {
    new Function('document', 'window', 'Element', source)(document, browser, browser.Element)
    document.dispatchEvent(new browser.Event('DOMContentLoaded'))
    frames.splice(0).forEach(callback => callback(0))
    assert.equal(
      browser.getComputedStyle(document.getElementById('contrast')!).color,
      'rgb(239, 240, 241)',
      'emitted bridge repairs dark-on-dark text',
    )
  } finally {
    await browser.happyDOM.abort()
  }
}
await withVerificationContext(base, async context => {
  const alice = await add(context, 'alice', ['mx.receiver.test; dmarc=pass header.from=example.test'])
  // Bob's sender forged a pass below the receiving server's failure.
  const bob = await add(context, 'bob', [
    'mx.receiver.test; dmarc=fail header.from=example.test',
    'mx.google.com; dkim=pass header.d=example.test; dmarc=pass',
  ])
  const silent = await add(context, 'silent', ['mx.receiver.test; dmarc=pass'], false)
  const route = '/api/mail/1/render'
  const policy = '/api/mail/1/sender-policy'
  const start = performance.now()
  await assertHeaderMatrix(alice)
  await assertBrowserDelivery(alice)
  const [a, b] = await Promise.all([ok(alice, route), ok(bob, route)])
  assert.ok(!('document' in a))
  assert.equal(
    (await context.request(a.frameUrl, { cookie: `imapmcp_session=${tokens.get(bob.id)}` })).status,
    404,
  )
  const frame = await context.request(a.frameUrl)
  assert.equal(frame.status, 200)
  assert.equal(frame.headers.get('content-security-policy-report-only'), null)
  assert.equal(frame.headers.get('x-frame-options'), 'SAMEORIGIN')
  assert.equal(frame.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(frame.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(frame.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.equal(frame.headers.get('cache-control'), 'no-store')
  assert.match(
    frame.headers.get('content-security-policy')!,
    /sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox;/,
  )
  assert.match(frame.headers.get('content-security-policy')!, /frame-ancestors 'self'/)
  assert.equal((await context.request(a.frameUrl)).status, 404)
  const documentA = await frame.text()
  const documentB = await (await context.request(b.frameUrl)).text()
  assert.ok(documentA.includes('alice private content'))
  assert.ok(!documentA.includes('bob private content'))
  assert.ok(documentB.includes('bob private content'))
  assert.equal(a.externalAllowed, false)
  assert.ok(!documentA.includes('https://assets.example.test'))
  await assertReadability(assertBridge(documentA))
  assert.ok(!documentA.includes('parent.document.cookie'))
  const once = await ok(alice, route, 'POST', { external: 'once' })
  assert.equal(once.externalAllowed, true)
  assert.equal(once.alwaysAllowed, false)
  const permitted = await (await context.request(once.frameUrl)).text()
  assert.ok(permitted.includes('src="https://assets.example.test/image.png"'))
  assertBridge(permitted)
  assert.equal((await ok(alice, route)).externalAllowed, false)
  assert.deepEqual(await ok(alice, policy, 'PUT', { allow: true }), {
    senderAddress: 'news@example.test',
    alwaysAllowed: true,
  })
  assert.equal((await ok(alice, route)).externalAllowed, true)
  assert.equal((await ok(bob, route)).externalAllowed, false)
  // A grant does not apply to mail that the receiving server did not verify; Allow once still works.
  await ok(bob, policy, 'PUT', { allow: true })
  const strict = await ok(bob, route)
  assert.equal(strict.externalAllowed, false)
  assert.equal(strict.alwaysAllowed, true)
  assert.equal(strict.senderVerified, false)
  assert.equal(strict.trustedReporter, 'mx.receiver.test')
  assert.equal((await ok(bob, route, 'POST', { external: 'once' })).externalAllowed, true)
  await ok(bob, policy, 'PUT', { allow: false })
  await ok(silent, policy, 'PUT', { allow: true })
  const noReporter = await ok(silent, route)
  assert.equal(noReporter.trustedReporter, null)
  assert.equal(noReporter.senderVerified, false)
  assert.equal(noReporter.alwaysAllowed, true)
  assert.equal(noReporter.externalAllowed, false)
  assert.equal((await ok(silent, route, 'POST', { external: 'once' })).externalAllowed, true)
  assert.equal(
    (await ok<{ senders: { address: string }[] }>(alice, '/api/settings/mail-rendering', 'GET')).senders[0]!
      .address,
    'news@example.test',
  )
  assert.deepEqual(
    (await ok<{ senders: { address: string }[] }>(bob, '/api/settings/mail-rendering', 'GET')).senders,
    [],
  )
  await ok(alice, policy, 'PUT', { allow: false })
  assert.equal((await ok(alice, route)).externalAllowed, false)
  assert.equal((await request(undefined, route)).status, 401)
  assert.equal((await request(alice, policy, 'PUT', { allow: true }, 'https://evil.example')).status, 403)
  assert.equal((await request(alice, route, 'POST', { external: 'unknown' })).status, 400)
  console.log(
    JSON.stringify(
      {
        tenantDocuments: 'isolated',
        default: 'external assets blocked',
        once: 'browser URLs enabled without saved permission',
        always: 'exact sender persisted for one account, applied to verified mail only',
        forgedAuthentication: 'grant blocked, Allow once still works',
        silentReceiver: 'topmost pass ignored, Allow once still works',
        revocation: 'blocked on next render',
        authentication: 'required',
        crossOriginWrites: 'blocked',
        readability: 'emitted hash-pinned script repairs low contrast',
        elapsedMs: Math.round(performance.now() - start),
      },
      null,
      2,
    ),
  )
})
