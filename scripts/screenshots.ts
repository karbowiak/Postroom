// Screenshots of the running dev server for visual review.
//
//   bun scripts/screenshots.ts [outDir] [--page=mail,calendar] [--viewport=desktop|phone] [--mail-accounts=2]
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
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { authDb, credentials, digest, saveCredentials } from '../server/lib/accounts'
import { accountContext, withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { listTags, recordAnnotation, saveTag } from '../server/lib/tags'
import { mailIdentity } from '../server/lib/mail-identity'
import { withVerificationContext } from './lib/verification-context'
import { chromiumExecutable } from './lib/chromium'
import { createGroupwareAccount } from '../server/lib/groupware-accounts'
import { createMailAccount } from '../server/lib/mail-accounts'

declare global {
  interface Window {
    recordCspViolation: (directive: string, source: string, disposition: string) => void
  }
}

type Scheme = 'dark' | 'light'
type Context = { mailId: number }
type Shot = { page: string; run: (page: Page, ctx: Context) => Promise<void> }

const viewports = {
  desktop: { width: 1440, height: 900 },
  laptop: { width: 1180, height: 820 },
  tablet: { width: 1024, height: 768 },
  // Galaxy Z Fold, unfolded in book posture.
  foldable: { width: 744, height: 860 },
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
/** --shifts: also photograph the server-rendered page with JavaScript off, and log layout shifts. */
const shifts = process.argv.includes('--shifts')

const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString()

const seedMailAccount = (label: string, user: string) =>
  createMailAccount({
    label,
    email: user,
    host: '127.0.0.1',
    port: 1,
    security: 'tls',
    user,
    password: 'unused',
  })

/** With --mail-accounts=2: the seeded mail becomes Personal, beside a small Work account. */
async function seedSecondMailAccount(work: Awaited<ReturnType<typeof createMailAccount>>) {
  const box = async (path: string, special: string | null) =>
    Number(
      (
        await db()
          .prepare(
            'INSERT INTO mailboxes(mail_account_id,path,name,special_use,remote_count,synced_at) VALUES(?,?,?,?,?,?)',
          )
          .run(work.id, path, path, special, 2, ago(0))
      ).lastInsertRowid,
    )
  const inbox = await box('INBOX', null)
  for (const [path, special] of [
    ['Sent Items', '\\Sent'],
    ['Archive', '\\Archive'],
    ['Clients', null],
  ] as const) {
    await box(path, special)
  }
  for (const [index, [sender, subject]] of [
    ['Charles Babbage <charles@engine.example.test>', 'Difference engine budget'],
    ['Mary Somerville <mary@engine.example.test>', 'Translation draft for review'],
  ].entries()) {
    await db()
      .prepare(
        'INSERT INTO messages(mailbox_id,uid,subject,sender,recipients,date,text,snippet,flags,content_hash,indexed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        inbox,
        index + 1,
        subject,
        sender,
        'ada@engine.example.test',
        ago(index * 3 + 1),
        subject,
        subject,
        '[]',
        hash(`work-${subject}`),
        ago(0),
      )
  }
}

async function seed() {
  const personalMail = await seedMailAccount('Personal', 'ada@example.test')
  const workMail =
    flag('mail-accounts') === '2' ? await seedMailAccount('Work', 'ada@engine.example.test') : null
  const ids: Context = { mailId: 0 }
  const box = async (path: string, name: string, count = 0) =>
    Number(
      (
        await db()
          .prepare(
            'INSERT INTO mailboxes(mail_account_id,path,name,remote_count,synced_at) VALUES(?,?,?,?,?)',
          )
          .run(personalMail.id, path, name, count, ago(0))
      ).lastInsertRowid,
    )
  const inbox = await box('INBOX', 'Inbox', 6)
  for (const [path, name] of [
    ['Archive', 'Archive'],
    ['Sent', 'Sent'],
    ['Drafts', 'Drafts'],
    ['Projects', 'Projects'],
    ['Projects/Clients', 'Clients'],
  ]) {
    await box(path!, name!)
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
  for (const [index, [sender, subject, snippet, seen]] of mails.entries()) {
    const id = Number(
      (
        await db()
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
          )
      ).lastInsertRowid,
    )
    if (index === 1) {
      ids.mailId = id
      // Keep the reader fixture entirely local: visual checks never need an IMAP connection.
      await db()
        .prepare(
          `INSERT INTO mail_render_cache(message_id,html,sender_address,inline_images,cached_at)
           VALUES(?,?,?,'{}',?)`,
        )
        .run(
          id,
          '<article style="font-family:system-ui;line-height:1.6;padding:24px;max-width:700px"><p>Hi Ada,</p><p>Can we move the review to Thursday afternoon? I would like to walk through the linker changes together.</p><p>Best regards,<br>Grace</p></article>',
          'grace@example.test',
          Date.now(),
        )
    }
  }

  // Two groupware accounts, marked as just synced so a running queue leaves the fake servers alone.
  const cloud = await createGroupwareAccount({
    kind: 'nextcloud',
    label: 'Home cloud',
    url: 'https://dav.example.test',
    user: 'ada',
    password: 'fixture',
    syncMinutes: null,
  })
  const office = await createGroupwareAccount({
    kind: 'caldav',
    label: 'Office calendars',
    url: 'https://calendar.example.test/dav',
    user: 'ada.lovelace',
    password: 'fixture',
    syncMinutes: 15,
  })
  await db()
    .prepare('UPDATE groupware_accounts SET synced_at=?,sync_requested_at=NULL')
    .run(Date.now() - 4 * 60_000)
  await db()
    .prepare('UPDATE groupware_accounts SET error=? WHERE id=?')
    .run('Rota: HTTP 403 Forbidden', office.id)
  const collection = async (kind: string, name: string, owner = cloud.id) =>
    Number(
      (
        await db()
          .prepare('INSERT INTO dav_collections(kind,url,name,synced_at,connection_id) VALUES(?,?,?,?,?)')
          .run(kind, `https://dav.example.test/${owner}/${kind}/${name}`, name, ago(0), owner)
      ).lastInsertRowid,
    )
  const personal = await collection('calendar', 'Personal')
  // A second account with a same-named calendar: the sidebar separates them by account.
  const work = await collection('calendar', 'Work', office.id)
  await collection('calendar', 'Personal', office.id)
  const people = await collection('contacts', 'Contacts')
  const putObject = async (collectionId: number, uid: string, lines: string[]) =>
    await db()
      .prepare('INSERT INTO dav_objects(collection_id,url,data,synced_at) VALUES(?,?,?,?)')
      .run(collectionId, `https://dav.example.test/${uid}`, lines.join('\r\n'), ago(0))

  const now = new Date()
  const month = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  const event = async (
    cal: number,
    uid: string,
    day: string,
    summary: string,
    timed?: [string, string],
    location = '',
  ) =>
    await putObject(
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
  await event(work, 'a', '03', 'Design review', ['0900', '1000'], 'Room 4')
  await event(work, 'b', '03', 'Lunch with Grace', ['1100', '1200'])
  await event(personal, 'c', '08', 'Climbing', ['1600', '1800'], 'Boulders')
  await event(work, 'd', '12', 'Quarterly planning')
  // A multi-day event crossing a week boundary, drawn as a spanning bar.
  await putObject(work, 'e/conference', [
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
  await event(personal, 'e', '15', 'Dinner at Ada’s', ['1730', '2100'], 'Nørrebro')
  await event(work, 'f', '21', 'Launch', ['0800', '0900'])
  await event(personal, 'g', '27', 'Train to Stockholm', ['0612', '1130'])
  for (const [uid, days, summary, hour] of [
    ['soon1', 1, 'Dentist', '09'],
    ['soon2', 3, 'Team offsite', '13'],
  ] as const) {
    const day = new Date(Date.now() + days * 86400_000).toISOString().slice(0, 10).replaceAll('-', '')
    await putObject(personal, `e/${uid}`, [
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

  const contact = async (name: string, email: string, phone: string, org = '', extra: string[] = []) =>
    await putObject(people, `c/${name}`, [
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
  await contact('Ada Lovelace', 'ada@example.test', '+44 20 7946 0000', 'Analytical Engines Ltd;Research', [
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
  await contact('Grace Hopper', 'grace@example.test', '+1 202 555 0100', 'US Navy')
  await contact('Margaret Hamilton', 'margaret@example.test', '+1 617 555 0199', 'MIT')
  await contact('Alan Turing', 'alan@example.test', '+44 161 496 0000')
  await contact('Linus Torvalds', 'linus@example.test', '+1 503 555 0123')
  await contact('Barbara Liskov', 'barbara@example.test', '+1 617 555 0144', 'MIT')
  await seedAIRequests()
  await seedTags(ids.mailId)
  await seedActivity(ids.mailId)
  if (workMail) await seedSecondMailAccount(workMail)
  return ids
}

/** A busy morning: repeated syncs and actions that the Activity page folds into single lines. */
async function seedActivity(messageId: number) {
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
    await run.run(randomUUID(), row[0], row[1], ago(hours), ago(hours), row[2], row[3], row[4])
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
    await action.run(randomUUID(), randomUUID(), kind, 'done', payload, at, at)
  }
  await seedQueue()
}

/** Background jobs for Activity and Settings → System: one running, two waiting, a day of history. */
async function seedQueue() {
  const accountId = accountContext().accountId!
  const job = authDb().prepare(
    `INSERT INTO queue.jobs(name,account_id,singleton_key,state,attempts,max_attempts,run_at,created_at,started_at,finished_at,locked_until,error,result)
    VALUES(?,?,?,?,?,3,?,?,?,?,?,?,?::jsonb)`,
  )
  const now = Date.now()
  const minutes = (value: number) => now - value * 60_000
  const rows: [string, string, number, number, number | null, string | null, number | null][] = [
    // name, state, attempts, minutes ago started, duration ms, error, processed
    ['embeddings:process', 'running', 1, 0.4, null, null, null],
    ['mail:sync', 'done', 1, 2, 4_200, null, 3],
    ['mail:folders', 'done', 1, 6, 380, null, 1],
    ['dav:sync', 'done', 1, 9, 2_900, null, 14],
    ['ai:classify', 'done', 1, 11, 7_600, null, 3],
    ['mail:keywords', 'failed', 3, 34, 1_100, 'Mail server rejected the keyword: too many flags', null],
    ['mail:sync', 'done', 2, 62, 5_100, null, 40],
    ['embeddings:process', 'done', 1, 70, 44_000, null, 320],
  ]
  for (const [name, state, attempts, ago, duration, error, processed] of rows) {
    const started = minutes(ago)
    await job.run(
      name,
      accountId,
      null,
      state,
      attempts,
      started,
      started,
      started,
      state === 'running' ? null : started + (duration || 0),
      state === 'running' ? now + 300_000 : null,
      error,
      processed === null ? null : JSON.stringify({ processed }),
    )
  }
  await job.run('mail:outbox', accountId, null, 'queued', 0, now + 40_000, now, null, null, null, null, null)
  await job.run(
    'dav:sync',
    accountId,
    null,
    'queued',
    0,
    now + 23 * 60_000,
    now,
    null,
    null,
    null,
    null,
    null,
  )
}

/** One applied tag and two AI suggestions on the opened message, as the reader header shows them. */
async function seedTags(messageId: number) {
  const identity = await mailIdentity(messageId)
  const tag = async (name: string, color: 'sky' | 'amber' | 'violet') => ({
    name,
    id:
      (await listTags()).find(item => item.name === name)?.id ??
      (await saveTag({ name, color, description: '', bundle: true })).id,
  })
  const reason = (name: string) => `Decision model matched the definition of ${name}.`
  // mirror=false: the disposable tenant has no real IMAP server to copy keywords to.
  await recordAnnotation(identity, await tag('Work', 'sky'), 'manual', 'accepted', null, null, null, false)
  await recordAnnotation(
    identity,
    await tag('Finance', 'amber'),
    'ai',
    'suggested',
    'cloudflare/clef-flash',
    0.86,
    reason('Finance'),
    false,
  )
  await recordAnnotation(
    identity,
    await tag('Travel', 'violet'),
    'ai',
    'suggested',
    'cloudflare/clef-flash',
    0.71,
    reason('Travel'),
    false,
  )
}

/** A day of model requests for the AI provider page, plus a real connection when a key file is given. */
async function seedAIRequests() {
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
  for (const [hours, ...row] of rows) await insert.run(Date.now() - hours * 3600_000, ...row)
  const keyFile = process.env.POSTROOM_SHOTS_AI_KEY_FILE
  if (keyFile) {
    const account = (await authDb()
      .prepare('SELECT id FROM accounts WHERE email LIKE ? ORDER BY created_at DESC')
      .get('postroom-shots-%')) as { id: string }
    await saveCredentials(account.id, {
      ...(await credentials(account.id)),
      ai: { baseUrl: 'https://router.requesty.ai/v1', apiKey: readFileSync(keyFile, 'utf8').trim() },
    })
  }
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
/** Set per shot with --shifts: photographs the first page a shot opens as the server sent it. */
let serverRendered: ((path: string) => Promise<void>) | null = null
async function open(page: Page, path: string) {
  await serverRendered?.(path)
  await page.goto(base + path, { waitUntil: 'load' })
  await page.waitForTimeout(1500)
  const notice = page.locator('.account-notice').getByRole('button', { name: 'Not now', exact: true })
  if (await notice.isVisible()) await notice.click()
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

// These helpers follow the visible copy of each control across workspace layouts.
async function openVisibleMailFolder(page: Page, path: string, account: string) {
  const navigation = page.getByRole('button', { name: 'Open navigation and folders', exact: true })
  if (await navigation.isVisible()) await navigation.click()
  const folders = page.locator('[aria-label="Mail folders"]').filter({ visible: true })
  const section = folders.getByRole('region', { name: account, exact: true })
  const scope = (await section.count()) ? section : folders
  const folder = scope.locator('[data-folder-path]').filter({ hasText: path }).filter({ visible: true })
  await folder.waitFor({ state: 'visible' })
  await folder.scrollIntoViewIfNeeded()
  return folder
}

const fixtureEvent = {
  day: new Date().toISOString().slice(0, 7) + '-03',
  summary: 'Design review',
}
async function openVisibleCalendarEvent(page: Page, event: typeof fixtureEvent) {
  const chip = page.locator('.cal-chip').filter({ hasText: event.summary }).filter({ visible: true })
  if (await chip.count()) return chip
  await page.locator(`[data-day="${event.day}"] .cal-day-number`).click()
  const agenda = page.getByRole('region', { name: 'Day agenda', exact: true })
  const row = agenda.getByRole('button').filter({ hasText: event.summary })
  await row.waitFor({ state: 'visible' })
  return row
}

const shots: (Shot & { applicable?: (viewport: string) => string | null })[] = [
  { page: 'mail', run: async (page, ctx) => await open(page, `/mail/${ctx.mailId}`) },
  { page: 'mail-list', run: async page => await open(page, '/mail/inbox') },
  { page: 'calendar', run: async page => await open(page, '/calendar') },
  { page: 'contacts', run: async page => await open(page, '/contacts') },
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
  {
    // Reloads an open contact's own address: it must render in place, without shifting.
    page: 'contact-reload',
    run: async page => {
      await open(page, '/contacts')
      await page.click('[data-contact]:has-text("Ada Lovelace")')
      await page.waitForTimeout(800)
      console.log('reload', page.url())
      await open(page, new URL(page.url()).pathname)
    },
  },
  {
    page: 'event-reload',
    run: async page => {
      await open(page, '/calendar')
      const event = await openVisibleCalendarEvent(page, fixtureEvent)
      const id = await event.getAttribute('data-event-id')
      if (!id) throw new Error('The fixture event has no ID')
      await event.click()
      await page.waitForTimeout(400)
      await page.getByRole('button', { name: 'Open event' }).click()
      await page.waitForURL(url => url.pathname === `/calendar/${encodeURIComponent(id)}`)
      const eventPath = new URL(page.url()).pathname
      console.log('reload', page.url())
      await open(page, eventPath)
      await page.getByRole('dialog').waitFor({ state: 'visible' })
      const title = page.getByRole('dialog').getByRole('textbox', { name: 'Title', exact: true })
      await title.waitFor()
      if ((await title.inputValue()) !== fixtureEvent.summary) throw new Error('Reload opened another event')
    },
  },
  { page: 'settings', run: async page => await open(page, '/settings/profile') },
  {
    page: 'system',
    run: page => open(page, '/settings/system').then(() => page.waitForTimeout(1500)),
  },
  { page: 'security', run: async page => await open(page, '/settings/security') },
  { page: 'notifications', run: async page => await open(page, '/settings/notifications') },
  { page: 'privacy', run: async page => await open(page, '/settings/privacy') },
  { page: 'search-settings', run: async page => await open(page, '/settings/search') },
  { page: 'sessions', run: async page => await open(page, '/settings/sessions') },
  { page: 'accounts', run: async page => await open(page, '/settings/accounts') },
  {
    page: 'accounts-add',
    run: async page => {
      await open(page, '/settings/accounts')
      await page.locator('.account-add').click()
      await page.waitForTimeout(300)
    },
  },
  {
    page: 'accounts-form',
    run: async page => {
      await open(page, '/settings/accounts')
      await page.locator('.account-add').click()
      await page.locator('[data-provider="icloud"]').click()
      await page.waitForTimeout(300)
    },
  },
  { page: 'users', run: async page => await open(page, '/settings/users') },
  { page: 'audit', run: async page => await open(page, '/settings/audit') },
  {
    page: 'login',
    run: async page => {
      await page.context().clearCookies()
      await open(page, '/login')
    },
  },
  {
    page: 'system-queue',
    run: async page => {
      await open(page, '/settings/system')
      await page.locator('#system-queue').scrollIntoViewIfNeeded()
      await page.waitForTimeout(400)
    },
  },
  {
    page: 'system-database',
    run: async page => {
      await open(page, '/settings/system')
      const panel = page.locator('[aria-labelledby="system-postgres"]')
      await panel.waitFor({ state: 'visible' })
      await panel.locator('summary').click()
      await panel.scrollIntoViewIfNeeded()
      await page.waitForTimeout(300)
    },
  },
  { page: 'about', run: page => open(page, '/settings/about').then(() => page.waitForTimeout(1500)) },
  { page: 'tags', run: async page => await open(page, '/settings/tags') },
  { page: 'ai-provider', run: async page => await open(page, '/settings/ai-provider') },
  {
    page: 'ai-tagging',
    run: async page => {
      await open(page, '/settings/ai')
      await page.getByRole('combobox', { name: 'Runs on', exact: true }).waitFor()
    },
  },
  {
    page: 'ai-search-rebuild',
    run: async page => {
      await open(page, '/settings/search')
      await page.getByRole('spinbutton', { name: 'Vector dimensions', exact: true }).fill('2048')
      await page.locator('.rebuild-warning').waitFor({ state: 'visible' })
      await page.locator('.rebuild-warning').scrollIntoViewIfNeeded()
    },
  },
  { page: 'connect', run: async page => await open(page, '/connect') },
  {
    page: 'activity',
    run: async page => {
      await open(page, '/activity')
      // Mail actions and AI spend load after the page renders.
      await page.waitForTimeout(2000)
    },
  },
  {
    page: 'activity-feed',
    run: async page => {
      await open(page, '/activity')
      await page.waitForTimeout(2000)
      await page.locator('.run-list').first().scrollIntoViewIfNeeded()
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
  { page: 'spotlight-results', run: async page => await spotlight(page, 'review') },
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
    page: 'folder-context',
    run: async page => {
      await open(page, '/mail/inbox')
      // A right-click on empty list space must not open the (empty) mail menu.
      await page.locator('.mail-list-pane .pane-header').click({ button: 'right' })
      await page.waitForTimeout(300)
      if (await page.locator('[role="menu"]').count()) throw new Error('Mail menu opened outside a message')
      await page.keyboard.press('Escape')
      await (await openVisibleMailFolder(page, 'Projects', 'Personal')).click({ button: 'right' })
      await page.getByRole('menu').waitFor({ state: 'visible' })
      await page.waitForTimeout(500)
    },
  },
  {
    page: 'folder-new',
    run: async page => {
      await open(page, '/mail/inbox')
      await (await openVisibleMailFolder(page, 'Projects', 'Personal')).click({ button: 'right' })
      await page.getByRole('menu').waitFor({ state: 'visible' })
      await page.getByRole('menuitem', { name: 'New subfolder…', exact: true }).click()
      await page.getByRole('dialog').getByRole('textbox', { name: 'Name', exact: true }).fill('Invoices')
      await page.waitForTimeout(400)
    },
  },
  {
    // Phones: a long press on a folder in the navigation drawer opens the folder menu.
    page: 'folder-press',
    applicable: viewport =>
      ['desktop', 'laptop'].includes(viewport) ? 'Long press requires the navigation drawer' : null,
    run: async page => {
      await open(page, '/mail/inbox')
      const target = (await (await openVisibleMailFolder(page, 'Projects', 'Personal')).elementHandle())!
      const box = (await target.boundingBox())!
      const point = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
      const touch = { pointerType: 'touch', isPrimary: true, pointerId: 7, button: 0, ...point }
      await target.dispatchEvent('pointerdown', touch)
      await page.waitForTimeout(1000)
      await target.dispatchEvent('pointerup', touch)
      await page.waitForTimeout(400)
      if (!(await page.getByText('Rename…', { exact: true }).count())) {
        throw new Error('Long press did not open the folder menu')
      }
      await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click({ trial: true })
    },
  },
  {
    page: 'folder-delete',
    run: async page => {
      await open(page, '/mail/inbox')
      await (await openVisibleMailFolder(page, 'Projects', 'Personal')).click({ button: 'right' })
      await page.getByRole('menu').waitFor({ state: 'visible' })
      await page.getByRole('menuitem', { name: 'Delete…', exact: true }).click()
      await page.getByRole('dialog').waitFor({ state: 'visible' })
      await page.waitForTimeout(400)
    },
  },
  {
    page: 'calendar-peek',
    run: async page => {
      await open(page, '/calendar')
      await (await openVisibleCalendarEvent(page, fixtureEvent)).click()
      await page.getByRole('article', { name: 'Event', exact: true }).waitFor({ state: 'visible' })
      await page.getByRole('button', { name: 'Open event', exact: true }).click({ trial: true })
      await page.waitForTimeout(900)
    },
  },
  {
    page: 'calendar-dialog',
    run: async page => {
      await open(page, '/calendar')
      await (await openVisibleCalendarEvent(page, fixtureEvent)).click()
      await page.waitForTimeout(400)
      await page.getByRole('button', { name: 'Open event' }).click()
      await page.getByRole('dialog').waitFor({ state: 'visible' })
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
      await (await openVisibleCalendarEvent(page, fixtureEvent)).click({ button: 'right' })
      await page.getByRole('menu').waitFor({ state: 'visible' })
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
    run: async page => {
      // A fresh draft is entirely local; replying would try to fetch MIME from the fake IMAP host.
      await open(page, '/mail/inbox')
      await page.getByRole('button', { name: 'Compose message', exact: true }).first().click()
      await page.waitForTimeout(2000)
    },
  },
]

const failures: { scenario: string; viewport: string; scheme: Scheme; error: string }[] = []
async function captureShot(
  browser: Browser,
  token: string,
  ctx: Context,
  shot: (typeof shots)[number],
  viewport: string,
  size: { width: number; height: number },
  scheme: Scheme,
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
    hasTouch: ['phone', 'foldable', 'tablet'].includes(viewport),
  })
  await context.addCookies([{ name: 'imapmcp_session', value: token, url: base }])
  const page = await context.newPage()
  if (process.argv.includes('--check-csp')) {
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
      serverRendered = null
    }
    page.on('console', message => {
      const text = message.text()
      if (text.startsWith('shift ') || /hydration/i.test(text)) console.log(name, text.slice(0, 300))
    })
    await page.addInitScript(logLayoutShifts)
  }
  try {
    await shot.run(page, ctx)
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
    serverRendered = null
    await context.close()
  }
  console.log(name)
}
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

  const ctx = await withAccount(account.id, seed)
  mkdirSync(outDir, { recursive: true })
  const browser = await chromium.launch({ executablePath: chromiumExecutable() })
  try {
    for (const scheme of ['dark', 'light'] as Scheme[]) {
      if (schemeFilter && schemeFilter !== scheme) continue
      for (const [viewport, size] of Object.entries(viewports)) {
        if (viewportFilter && viewportFilter !== viewport) continue
        for (const shot of shots) {
          if (pageFilter && !pageFilter.includes(shot.page)) continue
          await captureShot(browser, token, ctx, shot, viewport, size, scheme)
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
