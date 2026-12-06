import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { authDb, credentials, saveCredentials } from '../../server/lib/accounts'
import { accountContext } from '../../server/lib/account-context'
import { db, hash } from '../../server/lib/db'
import { listTags, recordAnnotation, saveTag } from '../../server/lib/tags'
import { mailIdentity } from '../../server/lib/mail-identity'
import { createGroupwareAccount } from '../../server/lib/groupware-accounts'
import { createMailAccount } from '../../server/lib/mail-accounts'

const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString()

const seedMailAccount = (label: string, user: string) =>
  createMailAccount({
    label,
    email: user,
    // A reserved test host: the shared dev server never syncs or listens to it.
    host: 'imap.example.invalid',
    port: 993,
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

export async function seedScreenshotAccount(secondMailAccount: boolean) {
  const personalMail = await seedMailAccount('Personal', 'ada@example.test')
  const workMail = secondMailAccount ? await seedMailAccount('Work', 'ada@engine.example.test') : null
  const ids = { mailId: 0 }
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
  // Attachment metadata only, as sync stores it: the files library lists it without a mail server.
  const files: Record<number, [string, string, number][]> = {
    1: [['linker-changes.pdf', 'application/pdf', 182_000]],
    2: [['ticket-CPH-STO.pdf', 'application/pdf', 96_000]],
    4: [['receipt.pdf', 'application/pdf', 41_000]],
    5: [
      ['launch-checklist.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 23_000],
      ['pad-diagram.png', 'image/png', 1_250_000],
      ['telemetry-logs.zip', 'application/zip', 8_400_000],
    ],
  }
  for (const [index, [sender, subject, snippet, seen]] of mails.entries()) {
    const attachments = (files[index] || []).map(([filename, contentType, size], at) => ({
      index: at,
      filename,
      contentType,
      size,
      inline: false,
    }))
    const id = Number(
      (
        await db()
          .prepare(
            'INSERT INTO messages(mailbox_id,uid,subject,sender,recipients,date,text,snippet,flags,attachments,content_hash,indexed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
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
            JSON.stringify(attachments),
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
    url: 'https://dav.example.invalid',
    user: 'ada',
    password: 'fixture',
    syncMinutes: null,
  })
  const office = await createGroupwareAccount({
    kind: 'caldav',
    label: 'Office calendars',
    url: 'https://calendar.example.invalid/dav',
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
  await event(work, 'a', '03', 'Design review', ['0900', '1000'], 'Room 4, Rådhuspladsen 1, København')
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
  await seedInboxBundles(inbox)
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

type InboxFixture = {
  hours: number
  sender: string
  subject: string
  snippet: string
  tags?: string[]
  seen?: boolean
  flagged?: boolean
}

/**
 * Card inbox fixtures: a Purchases bundle with unread and flagged mail, a Deliveries pair, a day of
 * read newsletters, one message with three tags, and a dense day four days back that continues on the
 * next page. Tags already exist from account seeding; the IMAP server is fake, so nothing mirrors.
 */
async function seedInboxBundles(inbox: number) {
  const fixtures: InboxFixture[] = [
    {
      hours: 0.5,
      sender: 'Kiln & Quill <orders@kiln.example.test>',
      subject: 'Order confirmed: Sage mug',
      snippet: 'Thanks for your order. One sage stoneware mug, ready to ship this week.',
      tags: ['Purchases'],
    },
    {
      hours: 1.5,
      sender: 'Paper Lane <hello@paperlane.example.test>',
      subject: 'Your receipt for notebooks',
      snippet: 'Two dot-grid notebooks, paid with the card ending 4242.',
      tags: ['Purchases', 'Finance', 'Newsletters'],
      flagged: true,
    },
    {
      hours: 2.5,
      sender: 'Kiln & Quill <orders@kiln.example.test>',
      subject: 'Leave a review of your last order',
      snippet: 'Tell other makers what you thought of the teapot.',
      tags: ['Purchases'],
      seen: true,
    },
    {
      hours: 3,
      sender: 'Pinepost Parcel <track@pinepost.example.test>',
      subject: 'Your scarf is on its way',
      snippet: 'Expected by Wednesday. Track the parcel with the number in this message.',
      tags: ['Deliveries'],
    },
    {
      hours: 4,
      sender: 'Pinepost Parcel <track@pinepost.example.test>',
      subject: 'We have your parcel details',
      snippet: 'The sender has created a label for your parcel.',
      tags: ['Deliveries'],
      seen: true,
    },
    ...['Weekly engine notes', 'Compiler digest', 'Typesetting monthly', 'Lab news'].map((subject, at) => ({
      hours: 27 + at,
      sender: `${subject} <news@digest.example.test>`,
      subject: `${subject}: issue ${12 + at}`,
      snippet: 'This week: three new essays, a reading list and an interview.',
      tags: ['Newsletters'],
      seen: true,
    })),
    ...Array.from({ length: 56 }, (_, at) => ({
      hours: 4 * 24 + 1 + at * 0.12,
      sender: `Build bot <ci@builds.example.test>`,
      subject: `Build ${1400 - at} passed on main`,
      snippet: 'All checks passed. The release candidate is ready for review.',
      seen: at > 2,
    })),
  ]
  // Deliveries is an optional preset; add it the way the tag library does.
  if (!(await listTags()).some(tag => tag.name === 'Deliveries')) {
    await saveTag({ name: 'Deliveries', color: 'teal', description: '', bundle: true })
  }
  const tags = new Map((await listTags()).map(tag => [tag.name, tag]))
  const insert = db().prepare(
    'INSERT INTO messages(mailbox_id,uid,subject,sender,recipients,date,text,snippet,flags,content_hash,indexed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
  )
  for (const [index, fixture] of fixtures.entries()) {
    const flags = [...(fixture.seen ? ['\\Seen'] : []), ...(fixture.flagged ? ['\\Flagged'] : [])]
    const id = Number(
      (
        await insert.run(
          inbox,
          100 + index,
          fixture.subject,
          fixture.sender,
          'you@example.test',
          ago(fixture.hours),
          fixture.snippet,
          fixture.snippet,
          JSON.stringify(flags),
          hash(`inbox-${index}-${fixture.subject}`),
          ago(0),
        )
      ).lastInsertRowid,
    )
    const identity = await mailIdentity(id)
    for (const name of fixture.tags || []) {
      const tag = tags.get(name)
      if (tag) await recordAnnotation(identity, tag, 'manual', 'accepted', null, null, null, false)
    }
  }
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
