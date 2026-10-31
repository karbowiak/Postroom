// Screenshots of the running dev server for visual review.
//
//   bun scripts/screenshots.ts [outDir] [--page=mail,calendar] [--viewport=desktop|phone]
//                              [--scheme=dark|light] [--base=http://localhost:3010]
//
// Registers a disposable tenant with synthetic mail, calendar and contacts, signs in with a short-lived
// session, photographs each page with playwright-core, then deletes the tenant. It never touches real
// accounts. Chromium comes from PLAYWRIGHT_CHROMIUM or the newest cached chromium-* in ms-playwright.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright-core'
import { authDb, credentials, registerAccount, digest, saveCredentials } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { listTags, mailIdentity, recordAnnotation, saveTag } from '../server/lib/tags'

type Scheme = 'dark' | 'light'
type Context = { mailId: number }
type Shot = { page: string; run: (page: Page, ctx: Context) => Promise<void> }

const viewports = {
  desktop: { width: 1440, height: 900 },
  laptop: { width: 1180, height: 820 },
  phone: { width: 390, height: 844 },
} as const

function flag(name: string) {
  return process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
}
const outDir = process.argv.slice(2).find(arg => !arg.startsWith('--')) || 'screenshots'
const base = flag('base') || 'http://localhost:3010'
const pageFilter = flag('page')?.split(',')
const viewportFilter = flag('viewport')
const schemeFilter = flag('scheme')

function chromiumExecutable() {
  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM
  if (fromEnv) return fromEnv
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright')
  const versions = existsSync(cache)
    ? readdirSync(cache)
        .filter(name => /^chromium-\d+$/.test(name))
        .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)))
    : []
  const candidates = [
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
  ]
  for (const version of versions) {
    for (const candidate of candidates) {
      const path = join(cache, version, candidate)
      if (existsSync(path)) return path
    }
  }
  throw new Error(
    `No Chromium found in ${cache}. Set PLAYWRIGHT_CHROMIUM or run: bunx playwright-core install chromium`,
  )
}

const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString()

function seed() {
  const ids: Context = { mailId: 0 }
  const box = (path: string, name: string) =>
    Number(
      db()
        .prepare('INSERT INTO mailboxes(path,name,remote_count,synced_at) VALUES(?,?,?,?)')
        .run(path, name, 6, ago(0)).lastInsertRowid,
    )
  const inbox = box('INBOX', 'Inbox')
  for (const [path, name] of [
    ['Archive', 'Archive'],
    ['Sent', 'Sent'],
    ['Drafts', 'Drafts'],
  ]) {
    box(path!, name!)
  }
  const mails = [
    [
      'Ada Lovelace <ada@example.test>',
      'Notes on the analytical engine',
      'I have added a few thoughts on the second table. Let me know if the ordering makes sense.',
      false,
    ],
    [
      'Grace Hopper <grace@example.test>',
      'Compiler review on Thursday',
      'Can we move the review to Thursday afternoon? I would like to walk through the linker changes.',
      false,
    ],
    [
      'Nordic Rail <tickets@example.test>',
      'Your booking: Copenhagen to Stockholm',
      'Departure 07:12 from Copenhagen Central. Seat 41, coach 5. Show this ticket on your phone.',
      true,
    ],
    [
      'Linus <linus@example.test>',
      'Re: patch series v3',
      'Applied, thanks. The second patch needed a small rebase but looks fine now.',
      true,
    ],
    [
      'Bookshop <hello@example.test>',
      'Your order has shipped',
      'Three books are on their way and should arrive on Monday.',
      true,
    ],
    [
      'Margaret Hamilton <margaret@example.test>',
      'Launch checklist',
      'Attached is the final checklist. Please double-check items 14 to 22 before Friday.',
      true,
    ],
  ] as const
  mails.forEach(([sender, subject, snippet, seen], index) => {
    const id = Number(
      db()
        .prepare(
          'INSERT INTO messages(mailbox_id,uid,subject,sender,recipients,date,text,snippet,flags,content_hash,indexed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          inbox,
          index + 1,
          subject,
          sender,
          'you@example.test',
          ago(index * 5),
          `${snippet}\n\nBest regards`,
          snippet,
          JSON.stringify(seen ? ['\\Seen'] : []),
          hash(subject),
          ago(0),
        ).lastInsertRowid,
    )
    if (index === 1) ids.mailId = id
  })

  const collection = (kind: string, name: string) =>
    Number(
      db()
        .prepare('INSERT INTO dav_collections(kind,url,name,synced_at) VALUES(?,?,?,?)')
        .run(kind, `https://dav.example.test/${kind}/${name}`, name, ago(0)).lastInsertRowid,
    )
  const personal = collection('calendar', 'Personal')
  const work = collection('calendar', 'Work')
  const people = collection('contacts', 'Contacts')
  const putObject = (collectionId: number, uid: string, lines: string[]) =>
    db()
      .prepare('INSERT INTO dav_objects(collection_id,url,data,synced_at) VALUES(?,?,?,?)')
      .run(collectionId, `https://dav.example.test/${uid}`, lines.join('\r\n'), ago(0))

  const now = new Date()
  const month = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  const event = (
    cal: number,
    uid: string,
    day: string,
    summary: string,
    timed?: [string, string],
    location = '',
  ) =>
    putObject(
      cal,
      `e/${uid}`,
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        `UID:${uid}`,
        ...(timed
          ? [`DTSTART:${month}${day}T${timed[0]}00Z`, `DTEND:${month}${day}T${timed[1]}00Z`]
          : [
              `DTSTART;VALUE=DATE:${month}${day}`,
              `DTEND;VALUE=DATE:${month}${String(Number(day) + 1).padStart(2, '0')}`,
            ]),
        `SUMMARY:${summary}`,
        location ? `LOCATION:${location}` : '',
        'END:VEVENT',
        'END:VCALENDAR',
      ].filter(Boolean),
    )
  event(work, 'a', '03', 'Design review', ['0900', '1000'], 'Room 4')
  event(work, 'b', '03', 'Lunch with Grace', ['1100', '1200'])
  event(personal, 'c', '08', 'Climbing', ['1600', '1800'], 'Boulders')
  event(work, 'd', '12', 'Quarterly planning')
  // A multi-day event crossing a week boundary, drawn as a spanning bar.
  putObject(work, 'e/conference', [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:conference',
    `DTSTART;VALUE=DATE:${month}17`,
    `DTEND;VALUE=DATE:${month}21`,
    'SUMMARY:Nordic.js conference',
    'END:VEVENT',
    'END:VCALENDAR',
  ])
  event(personal, 'e', '15', 'Dinner at Ada’s', ['1730', '2100'], 'Nørrebro')
  event(work, 'f', '21', 'Launch', ['0800', '0900'])
  event(personal, 'g', '27', 'Train to Stockholm', ['0612', '1130'])
  for (const [uid, days, summary, hour] of [
    ['soon1', 1, 'Dentist', '09'],
    ['soon2', 3, 'Team offsite', '13'],
  ] as const) {
    const day = new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10).replaceAll('-', '')
    putObject(personal, `e/${uid}`, [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTART:${day}T${hour}0000Z`,
      `DTEND:${day}T${hour}5900Z`,
      `SUMMARY:${summary}`,
      'END:VEVENT',
      'END:VCALENDAR',
    ])
  }

  const contact = (name: string, email: string, phone: string, org = '', extra: string[] = []) =>
    putObject(people, `c/${name}`, [
      'BEGIN:VCARD',
      'VERSION:3.0',
      `FN:${name}`,
      `EMAIL;TYPE=work:${email}`,
      `TEL;TYPE=cell:${phone}`,
      ...(org ? [`ORG:${org}`] : []),
      ...extra,
      'END:VCARD',
    ])
  // One fully filled card, to show every section of the contact view and editor.
  const soon = new Date(Date.now() + 9 * 86_400_000)
  contact('Ada Lovelace', 'ada@example.test', '+44 20 7946 0000', 'Analytical Engines Ltd;Research', [
    'N:Lovelace;Ada;King;Countess;',
    'NICKNAME:Ada',
    'TITLE:Lead mathematician',
    'EMAIL;TYPE=home:ada.home@example.test',
    'TEL;TYPE=work:+44 20 7946 0001',
    'ADR;TYPE=home:;;12 St James Square;London;;SW1Y 4JH;United Kingdom',
    'URL:https://ada.example.test',
    'X-SOCIALPROFILE;TYPE=mastodon:ada@math.example.test',
    'X-SOCIALPROFILE;TYPE=github:ada',
    `BDAY:1815-${String(soon.getMonth() + 1).padStart(2, '0')}-${String(soon.getDate()).padStart(2, '0')}`,
    'ANNIVERSARY:1835-07-08',
    'RELATED;TYPE=spouse:William King',
    'CATEGORIES:Friends,Science',
    'TZ:Europe/London',
    'item1.X-POSTROOM-FIELD:Difference engine',
    'item1.X-ABLabel:Favourite machine',
    'NOTE:Met at the Babbage salon.\\nPrefers letters to telegrams.',
  ])
  contact('Grace Hopper', 'grace@example.test', '+1 202 555 0100', 'US Navy')
  contact('Margaret Hamilton', 'margaret@example.test', '+1 617 555 0199', 'MIT')
  contact('Alan Turing', 'alan@example.test', '+44 161 496 0000')
  contact('Linus Torvalds', 'linus@example.test', '+1 503 555 0123')
  contact('Barbara Liskov', 'barbara@example.test', '+1 617 555 0144', 'MIT')
  seedAIRequests()
  seedTags(ids.mailId)
  seedActivity(ids.mailId)
  return ids
}

/** A busy morning: repeated syncs and actions that the Activity page folds into single lines. */
function seedActivity(messageId: number) {
  const run = db().prepare(
    'INSERT INTO sync_runs(id,source,status,started_at,finished_at,processed,detail,error) VALUES(?,?,?,?,?,?,?,?)',
  )
  const runs: [number, string, string, number, string | null, string | null][] = [
    [0.05, 'mail', 'success', 3, 'IDLE push', null],
    [0.2, 'mail', 'success', 0, 'IDLE push', null],
    [0.4, 'mail', 'success', 1, 'IDLE push', null],
    [0.6, 'nextcloud', 'success', 12, '3 calendars · 2 address books', null],
    [1, 'nextcloud', 'partial', 4, null, 'One address book could not be read: HTTP 403'],
    [1.5, 'mail', 'success', 2, 'IDLE push', null],
    [3, 'mail', 'failed', 0, null, 'Connection closed by the server'],
    [5, 'mail', 'success', 40, 'Full pass', null],
  ]
  for (const [hours, ...row] of runs) {
    run.run(randomUUID(), row[0], row[1], ago(hours), ago(hours), row[2], row[3], row[4])
  }
  const action = db().prepare(
    'INSERT INTO mail_actions(id,request_key,kind,state,payload,created_at,finished_at) VALUES(?,?,?,?,?,?,?)',
  )
  const actions: [number, string, number, string?][] = [
    [0.1, 'read', 1],
    [0.15, 'read', 1],
    [0.2, 'read', 3],
    [0.5, 'archive', 2],
    [0.8, 'move', 1, 'Receipts'],
    [1.2, 'flag', 1],
    [2, 'trash', 4],
    [4, 'junk', 1],
  ]
  for (const [hours, kind, count, folder] of actions) {
    const at = Date.now() - hours * 3600_000
    const payload = JSON.stringify({ action: kind, messageIds: Array(count).fill(messageId), folder })
    action.run(randomUUID(), randomUUID(), kind, 'done', payload, at, at)
  }
}

/** One applied tag and two AI suggestions on the opened message, as the reader header shows them. */
function seedTags(messageId: number) {
  const identity = mailIdentity(messageId)
  const tag = (name: string, color: 'sky' | 'amber' | 'violet') => ({
    name,
    id:
      listTags().find(item => item.name === name)?.id ??
      saveTag({ name, color, description: '', bundle: true }).id,
  })
  const reason = (name: string) => `Decision model matched the definition of ${name}.`
  // mirror=false: the disposable tenant has no real IMAP server to copy keywords to.
  recordAnnotation(identity, tag('Work', 'sky'), 'manual', 'accepted', null, null, null, false)
  recordAnnotation(
    identity,
    tag('Finance', 'amber'),
    'ai',
    'suggested',
    'cloudflare/clef-flash',
    0.86,
    reason('Finance'),
    false,
  )
  recordAnnotation(
    identity,
    tag('Travel', 'violet'),
    'ai',
    'suggested',
    'cloudflare/clef-flash',
    0.71,
    reason('Travel'),
    false,
  )
}

/** A day of model requests for the AI provider page, plus a real connection when a key file is given. */
function seedAIRequests() {
  const insert = db().prepare(
    `INSERT INTO ai_requests(created_at,purpose,provider,model,items,input_tokens,output_tokens,cost,duration_ms,ok,error)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  )
  const remote = 'router.requesty.ai'
  const rows: [
    number,
    string,
    string,
    string,
    number,
    number,
    number,
    number | null,
    number,
    number,
    string | null,
  ][] = [
    [0.1, 'classify', remote, 'google/gemini-2.5-flash-lite', 1, 1840, 62, 0.000209, 1240, 1, null],
    [0.4, 'search', 'ollama', 'postroom-embedding:4k', 1, 14, 0, 0, 180, 1, null],
    [0.6, 'classify', remote, 'google/gemini-2.5-flash-lite', 1, 2230, 71, 0.000251, 1610, 1, null],
    [1.5, 'embed', 'ollama', 'postroom-embedding:4k', 16, 5120, 0, 0, 2210, 1, null],
    [
      2,
      'test',
      remote,
      'openai/gpt-5.6-luna',
      1,
      1650,
      48,
      null,
      30000,
      0,
      'router.requesty.ai did not answer within 90 seconds. Try again or pick a faster model.',
    ],
    [5, 'classify', 'ollama', 'postroom-d3:4k', 1, 0, 0, 0, 3400, 1, null],
  ]
  for (const [hours, ...row] of rows) insert.run(Date.now() - hours * 3600_000, ...row)
  const keyFile = process.env.POSTROOM_SHOTS_AI_KEY_FILE
  if (keyFile) {
    const account = authDb()
      .prepare('SELECT id FROM accounts WHERE email LIKE ? ORDER BY created_at DESC')
      .get('postroom-shots-%') as { id: string }
    saveCredentials(account.id, {
      ...credentials(account.id),
      ai: { baseUrl: 'https://router.requesty.ai/v1', apiKey: readFileSync(keyFile, 'utf8').trim() },
    })
  }
}

async function open(page: Page, path: string) {
  await page.goto(base + path, { waitUntil: 'load' })
  await page.waitForTimeout(1500)
}
async function spotlight(page: Page, query?: string) {
  await open(page, '/mail/inbox')
  await page.click('.nav-search')
  await page.waitForTimeout(900)
  if (query) {
    await page.keyboard.type(query)
    await page.waitForTimeout(1800)
  }
}

const shots: Shot[] = [
  { page: 'mail', run: (page, ctx) => open(page, `/mail/${ctx.mailId}`) },
  { page: 'mail-list', run: page => open(page, '/mail/inbox') },
  { page: 'calendar', run: page => open(page, '/calendar') },
  { page: 'contacts', run: page => open(page, '/contacts') },
  {
    page: 'contact',
    run: async page => {
      await open(page, '/contacts')
      await page.click('[data-contact]:has-text("Ada Lovelace")')
      await page.waitForTimeout(1200)
    },
  },
  {
    page: 'contact-edit',
    run: async page => {
      await open(page, '/contacts')
      await page.click('[data-contact]:has-text("Ada Lovelace")')
      await page.waitForTimeout(800)
      await page.click('button:has-text("Edit")')
      await page.waitForTimeout(1200)
    },
  },
  { page: 'settings', run: page => open(page, '/settings?section=appearance') },
  { page: 'ai-provider', run: page => open(page, '/settings?section=ai-provider') },
  {
    page: 'ai-tagging',
    run: async page => {
      await open(page, '/settings?section=ai')
      await page.getByRole('combobox').filter({ hasText: 'Local Ollama' }).first().click()
      await page.getByRole('option', { name: /AI provider/ }).click()
      await page.waitForTimeout(2500)
      await page.fill('input[aria-label="Search models"]', 'clef')
      await page.getByRole('option').first().click()
      await page.waitForTimeout(500)
    },
  },
  {
    page: 'ai-search-rebuild',
    run: async page => {
      await open(page, '/settings?section=search')
      await page.getByRole('combobox').filter({ hasText: 'Local Ollama' }).first().click()
      await page.getByRole('option', { name: /AI provider/ }).click()
      await page.waitForTimeout(2000)
      await page.fill('input[aria-label="Search models"]', 'qwen3')
      await page.getByRole('option').first().click()
      await page.waitForTimeout(500)
      await page.locator('.rebuild-warning').scrollIntoViewIfNeeded()
    },
  },
  { page: 'connect', run: page => open(page, '/connect') },
  {
    page: 'activity',
    run: async page => {
      await open(page, '/activity')
      // Mail actions and AI spend load after the page renders.
      await page.waitForTimeout(2000)
    },
  },
  {
    page: 'spotlight-empty',
    run: async page => {
      await open(page, '/mail/inbox')
      await page.evaluate(() =>
        localStorage.setItem('postroom.recent-searches', JSON.stringify(['launch checklist', 'invoice'])),
      )
      await spotlight(page)
    },
  },
  { page: 'spotlight-results', run: page => spotlight(page, 'review') },
  {
    page: 'mail-select',
    run: async page => {
      await open(page, '/mail/inbox')
      const rows = page.locator('.message-list-button')
      await rows.nth(0).click({ modifiers: ['Meta'] })
      await rows.nth(3).click({ modifiers: ['Shift'] })
      await page.click('.selection-menu')
      await page.waitForTimeout(500)
    },
  },
  {
    page: 'mail-context',
    run: async page => {
      await open(page, '/mail/inbox')
      const rows = page.locator('.message-list-button')
      await rows.nth(1).click({ modifiers: ['Meta'] })
      await rows.nth(2).click({ modifiers: ['Meta'] })
      await rows.nth(2).click({ button: 'right' })
      await page.waitForTimeout(500)
      await page.getByText('Move to', { exact: true }).hover()
      await page.waitForTimeout(500)
    },
  },
  {
    page: 'calendar-peek',
    run: async page => {
      await open(page, '/calendar')
      await page.locator('.cal-chip').first().click()
      await page.waitForTimeout(900)
    },
  },
  {
    page: 'calendar-dialog',
    run: async page => {
      await open(page, '/calendar')
      await page.locator('.cal-chip').first().click()
      await page.waitForTimeout(400)
      await page.getByRole('button', { name: 'Open event' }).click()
      await page.waitForTimeout(800)
    },
  },
  {
    page: 'calendar-new',
    run: async page => {
      await open(page, '/calendar')
      await page.getByRole('button', { name: 'New event', exact: true }).click()
      await page.waitForTimeout(800)
    },
  },
  {
    page: 'calendar-context',
    run: async page => {
      await open(page, '/calendar')
      await page.locator('.cal-chip').first().click({ button: 'right' })
      await page.waitForTimeout(700)
    },
  },
  {
    page: 'calendar-week',
    run: async page => {
      await open(page, '/calendar')
      await page.getByRole('button', { name: 'Week', exact: true }).click()
      await page.waitForTimeout(900)
    },
  },
  {
    page: 'calendar-day',
    run: async page => {
      await open(page, '/calendar')
      await page.locator('.cal-day-number').nth(5).click()
      await page.getByRole('button', { name: 'Day', exact: true }).click()
      await page.waitForTimeout(900)
    },
  },
  {
    page: 'compose',
    run: async (page, ctx) => {
      await open(page, `/mail/${ctx.mailId}`)
      await page.getByRole('button', { name: 'Reply', exact: true }).first().click()
      await page.waitForTimeout(2000)
    },
  },
]

const account = registerAccount({
  host: '127.0.0.1',
  port: 1,
  user: `postroom-shots-${randomUUID()}@example.test`,
  password: '',
})
const token = randomUUID()
authDb()
  .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
  .run(digest(token), account.id, account.email, Date.now() + 15 * 60_000)

try {
  const ctx = withAccount(account.id, seed)
  mkdirSync(outDir, { recursive: true })
  const browser = await chromium.launch({ executablePath: chromiumExecutable() })
  try {
    for (const scheme of ['dark', 'light'] as Scheme[]) {
      if (schemeFilter && schemeFilter !== scheme) continue
      for (const [viewport, size] of Object.entries(viewports)) {
        if (viewportFilter && viewportFilter !== viewport) continue
        for (const shot of shots) {
          if (pageFilter && !pageFilter.includes(shot.page)) continue
          const context = await browser.newContext({
            viewport: size,
            colorScheme: scheme,
            hasTouch: viewport === 'phone',
          })
          await context.addCookies([{ name: 'imapmcp_session', value: token, url: base }])
          const page = await context.newPage()
          const name = `${viewport}-${shot.page}-${scheme}`
          page.on('pageerror', error => console.log('pageerror', name, error.message))
          try {
            await shot.run(page, ctx)
          } catch (error) {
            // Keep going and capture the page as it was, so a broken step is visible.
            console.log('failed', name, error instanceof Error ? error.message.split('\n')[0] : error)
          }
          await page.screenshot({ path: join(outDir, `${name}.png`) })
          await context.close()
          console.log(name)
        }
      }
    }
  } finally {
    await browser.close()
  }
} finally {
  withAccount(account.id, () => db().close())
  authDb().prepare('DELETE FROM sessions WHERE account_id=?').run(account.id)
  authDb().prepare('DELETE FROM accounts WHERE id=?').run(account.id)
  for (const suffix of ['', '-wal', '-shm']) rmSync(account.database_path + suffix, { force: true })
  console.log('cleaned up', account.id)
}
