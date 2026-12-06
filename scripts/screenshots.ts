// Screenshots of the running dev server for visual review.
//
//   bun scripts/screenshots.ts [outDir] [--page=mail,calendar] [--viewport=wide|desktop|phone|landscape|narrow] [--mail-accounts=0|2]
//                              [--scheme=dark|light] [--base=http://localhost:3010] [--shifts] [--check-csp]
//
// --shifts also saves each page as the server sent it (<name>-ssr.png/.html/.txt, JavaScript off) next
// to the hydrated <name>.txt, and logs layout shifts and hydration warnings. Diff the two .txt files to
// find content that only appears after load; point --base at a production build for real timings.
//
// Registers a disposable tenant with synthetic mail, calendar and contacts, signs in with a short-lived
// session, photographs each page with playwright-core, then deletes the tenant. It never touches real
// accounts. Chromium comes from PLAYWRIGHT_CHROMIUM or the newest cached chromium-* in ms-playwright.
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { authDb, digest } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { withVerificationContext } from './lib/verification-context'
import { chromiumExecutable } from './lib/chromium'
import { seedScreenshotAccount } from './lib/screenshot-seed'
import { shots } from './lib/screenshot-shots'
import { captureShot, type Scheme, type CaptureFailure } from './lib/screenshot-capture'

const viewports = {
  wide: { width: 2560, height: 1080 },
  desktop: { width: 1440, height: 900 },
  laptop: { width: 1180, height: 820 },
  tablet: { width: 1024, height: 768 },
  // Galaxy Z Fold, unfolded in book posture.
  foldable: { width: 744, height: 860 },
  phone: { width: 390, height: 844 },
  // A phone on its side: tablet layout, very little height.
  landscape: { width: 844, height: 390 },
  // The narrowest supported phone layout.
  narrow: { width: 320, height: 700 },
} as const

function flag(name: string) {
  return process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
}
const outDir = process.argv.slice(2).find(arg => !arg.startsWith('--')) || 'screenshots'
const base = flag('base') || 'http://localhost:3010'
const pageFilter = flag('page')?.split(',')
const viewportFilter = flag('viewport')
const schemeFilter = flag('scheme')
/** --shifts: also photograph the server-rendered page with JavaScript off, and log layout shifts. */
const shifts = process.argv.includes('--shifts')

const failures: CaptureFailure[] = []
const captureOptions = { base, outDir, shifts, checkCsp: process.argv.includes('--check-csp'), failures }
if (pageFilter?.some(name => !shots.some(shot => shot.page === name))) {
  throw new Error('Unknown page filter')
}
if (viewportFilter && !(viewportFilter in viewports)) throw new Error('Unknown viewport filter')
if (schemeFilter && !['dark', 'light'].includes(schemeFilter)) throw new Error('Unknown scheme filter')

const capturedUserId = await withVerificationContext(base, async verification => {
  const account = await verification.createAccount('postroom-shots')
  verification.defer(async () => {
    await authDb().prepare('DELETE FROM invites WHERE created_by=?').run(account.id)
  })
  // An administrator, so Administration renders; two invites give it something to list.
  await authDb().prepare("UPDATE accounts SET role='admin',name='Ada Lovelace' WHERE id=?").run(account.id)
  const invite = authDb().prepare(
    'INSERT INTO invites(token_hash,email,role,note,created_by,created_at,expires_at) VALUES(?,?,?,?,?,?,?)',
  )
  await invite.run(
    digest(randomUUID()),
    'grace@example.test',
    'user',
    'Compiler team',
    account.id,
    Date.now(),
    Date.now() + 6 * 86_400_000,
  )
  await invite.run(
    digest(randomUUID()),
    null,
    'admin',
    '',
    account.id,
    Date.now() - 86_400_000,
    Date.now() + 86_400_000,
  )
  const { token } = await verification.issueSession(account, 15 * 60_000)

  // --mail-accounts=0 keeps the fresh user as registered: no mailbox, mail, calendars or contacts.
  const { mailId } =
    flag('mail-accounts') === '0'
      ? { mailId: 0 }
      : await withAccount(account.id, () => seedScreenshotAccount(flag('mail-accounts') === '2'))
  mkdirSync(outDir, { recursive: true })
  const browser = await chromium.launch({ executablePath: chromiumExecutable() })
  try {
    for (const scheme of ['dark', 'light'] as Scheme[]) {
      if (schemeFilter && schemeFilter !== scheme) continue
      for (const [viewport, size] of Object.entries(viewports)) {
        if (viewportFilter && viewportFilter !== viewport) continue
        for (const shot of shots) {
          if (pageFilter && !pageFilter.includes(shot.page)) continue
          await captureShot(browser, token, mailId, shot, viewport, size, scheme, captureOptions)
        }
      }
    }
  } finally {
    await browser.close()
  }
  return account.id
})
console.log('cleaned up', capturedUserId)

if (failures.length) {
  console.error('Screenshot failures:', JSON.stringify(failures, null, 2))
  process.exitCode = 1
}
