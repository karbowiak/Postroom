import { afterAll, describe, expect, it, vi } from 'vitest'
import { simpleParser } from 'mailparser'
import { aligned, authenticationReport, senderVerdict } from '../server/lib/mail-render/authentication'
import { createMailAccount } from '../server/lib/mail-accounts'
import { majorityReporter } from '../server/lib/mail-render/trusted-reporter'
import {
  cacheParsedMail,
  externalConsent,
  renderMail,
  setSenderAllowed,
} from '../server/lib/mail-render/cache'
import { registerAccount } from '../server/lib/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'
import { inspectMail } from '../server/lib/mail-source'

const message = (from: string, ...headers: string[]) =>
  simpleParser(
    `${headers.map(header => `Authentication-Results: ${header}\r\n`).join('')}From: ${from}\r\nMIME-Version: 1.0\r\nContent-Type: text/html\r\n\r\n<p>Hello<img src="https://assets.example.test/x.png"></p>`,
    { skipImageLinks: true, skipTextToHtml: true },
  )
const verdict = async (from: string, ...headers: string[]) => {
  const parsed = await message(from, ...headers)
  const report = authenticationReport(parsed, parsed.from!.value[0]!.address!)
  return senderVerdict(report, 'mx.test')
}

describe('Sender verdict from the receiving server', () => {
  it('reads only the topmost Authentication-Results header', async () => {
    // The receiving server prepends its report; the sender's forged pass sits below it.
    const forged = await verdict(
      'news@shop.example',
      'mx.test; spf=fail smtp.mailfrom=attacker.example; dkim=none; dmarc=fail header.from=shop.example',
      'mx.google.com; spf=pass smtp.mailfrom=shop.example; dkim=pass header.d=shop.example; dmarc=pass header.from=shop.example',
    )
    expect(forged).toEqual({
      reporter: 'mx.test',
      results: [
        { method: 'spf', result: 'fail', domain: 'attacker.example', aligned: false },
        { method: 'dkim', result: 'none', domain: null, aligned: false },
        { method: 'dmarc', result: 'fail', domain: 'shop.example', aligned: true },
      ],
      verified: false,
    })
  })
  it('verifies on DMARC pass or on a DKIM pass aligned with From', async () => {
    expect(
      (await verdict('news@shop.example', 'mx.test; dmarc=pass header.from=shop.example')).verified,
    ).toBe(true)
    expect((await verdict('news@shop.example', 'mx.test; dmarc=pass')).verified).toBe(true)
    expect(
      (await verdict('news@shop.example', 'mx.test; dkim=pass header.d=mail.shop.example')).verified,
    ).toBe(true)
    expect(
      (await verdict('news@news.shop.example', 'mx.test; dkim=pass header.i=@shop.example')).verified,
    ).toBe(true)
  })
  it('does not verify on SPF alone, an unaligned DKIM pass, a misaligned DMARC pass or no report', async () => {
    for (const header of [
      'mx.test; spf=pass smtp.mailfrom=news@shop.example',
      'mx.test; dkim=pass header.d=bulk-mailer.example; dmarc=none',
      'mx.test; dmarc=pass header.from=other.example',
      'mx.test; dkim=fail header.d=shop.example; dmarc=fail',
      'mx.test; none',
    ]) {
      expect((await verdict('news@shop.example', header)).verified, header).toBe(false)
    }
    expect(await verdict('news@shop.example')).toEqual({ reporter: null, results: [], verified: false })
    const report = authenticationReport(await message('news@shop.example', 'mx.test; dmarc=pass'), null)
    expect(senderVerdict(report, 'mx.test').verified).toBe(false)
  })
  it('handles folding, comments, quoted values, method versions and internationalized domains', async () => {
    const result = await verdict(
      'Läden <news@bücher.example>',
      '"MX.Test" 1;\r\n\tdkim/1=pass (2048-bit key; unprotected) header.d="xn--bcher-kva.example" header.s=one;\r\n dmarc=PASS (p=reject; dis=none) header.from=BÜCHER.example',
    )
    expect(result.results).toEqual([
      { method: 'dkim', result: 'pass', domain: 'xn--bcher-kva.example', aligned: true },
      { method: 'dmarc', result: 'pass', domain: 'xn--bcher-kva.example', aligned: true },
    ])
    expect(result.verified).toBe(true)
  })
  it('requires a complete reporter id and ignores only its numeric version', async () => {
    expect((await verdict('a@example.test', 'Mx.Test(version)2; dmarc=pass')).verified).toBe(true)
    for (const id of ['mx.test extra', 'mx(comment).test', 'mx.test.other']) {
      expect(
        (await verdict('a@example.test', `${id}; dmarc=pass`, 'mx.test; dmarc=pass')).reporter,
      ).toBeNull()
    }
  })
  it('approximates alignment as equal domains or a subdomain, never siblings', () => {
    expect(aligned('shop.example', 'shop.example')).toBe(true)
    expect(aligned('mail.shop.example', 'shop.example')).toBe(true)
    expect(aligned('shop.example', 'mail.shop.example')).toBe(true)
    expect(aligned('news.shop.example', 'mail.shop.example')).toBe(false)
    expect(aligned('evilshop.example', 'shop.example')).toBe(false)
    expect(aligned(null, 'shop.example')).toBe(false)
  })
})

const source = vi.hoisted(() => ({ read: vi.fn<() => Promise<Buffer>>() }))
vi.mock('../server/lib/mail-fetch', () => ({ mailSource: source.read }))

async function inbox(email: string) {
  const service = await createMailAccount({
    label: '',
    email,
    user: email,
    host: '127.0.0.1',
    port: 1,
    security: 'tls',
    password: '',
  })
  return (
    await db()
      .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox')")
      .run(service.id)
  ).lastInsertRowid
}
async function store(mailbox: number, uid: number, from: string, ...headers: string[]) {
  const { lastInsertRowid: id } = await db()
    .prepare(
      "INSERT INTO messages(mailbox_id,uid,subject,date,text,content_hash,indexed_at) VALUES(?,?,'Grant','now','Hello',?,'now')",
    )
    .run(mailbox, uid, hash(`grant-${uid}`))
  await cacheParsedMail(id, await message(from, ...headers))
  return id
}
const pass = 'MX.Receiver.Test 1; dmarc=pass'

describe('Saved sender grants', async () => {
  const account = await registerAccount({
    host: '127.0.0.1',
    port: 1,
    user: 'render-verdict@example.test',
    password: '',
  })
  afterAll(() => withAccount(account.id, () => undefined))
  it('apply only to verified mail, while Allow once works for any message', async () => {
    await withAccount(account.id, async () => {
      const mailbox = await inbox('inbox@grants.test')
      for (let uid = 1; uid <= 8; uid++) await store(mailbox, uid, `reader@sender${uid}.test`, pass)
      const read = async (uid: number, ...headers: string[]) =>
        renderMail(await store(mailbox, uid, 'news@shop.example', ...headers))
      const verified = await read(9, 'mx.receiver.test; dmarc=pass header.from=shop.example')
      const failed = await read(10, 'mx.receiver.test; dmarc=fail header.from=shop.example')
      const forged = await read(11, 'mx.receiver.test; dmarc=none', 'mx.google.com; dmarc=pass')
      const silent = await read(12)
      const different = await read(13, 'other.test; dmarc=pass', pass)
      expect(verified.verdict).toMatchObject({ reporter: 'mx.receiver.test', verified: true })
      expect(different.trustedReporter).toBe('mx.receiver.test')
      expect(different.verdict).toEqual({ reporter: null, results: [], verified: false })
      for (const mail of [verified, failed, forged, silent, different]) {
        expect(await externalConsent(mail, 'default')).toEqual({
          alwaysAllowed: false,
          senderVerified: mail === verified,
          allowed: false,
        })
      }
      await setSenderAllowed('news@shop.example', true)
      expect(await externalConsent(verified, 'default')).toEqual({
        alwaysAllowed: true,
        senderVerified: true,
        allowed: true,
      })
      for (const mail of [failed, forged, silent, different]) {
        expect(await externalConsent(mail, 'default')).toEqual({
          alwaysAllowed: true,
          senderVerified: false,
          allowed: false,
        })
        expect((await externalConsent(mail, 'once')).allowed).toBe(true)
      }
    })
  })
  it('remeasures each connected account even on a cache hit, including mail without a report', async () => {
    await withAccount(account.id, async () => {
      const first = await inbox('first@change.test')
      const second = await inbox('second@change.test')
      const older = await store(first, 1, 'news@shop.example', pass)
      const other = await store(second, 1, 'news@shop.example', pass)
      await setSenderAllowed('news@shop.example', true)
      for (let uid = 2; uid <= 6; uid++) {
        await store(first, uid, `a@sender${uid}.test`, pass)
        await store(second, uid, `a@sender${uid}.test`)
      }
      expect((await renderMail(older)).verdict.verified).toBe(true)
      const unsupported = await renderMail(other)
      expect(unsupported.trustedReporter).toBeNull()
      expect((await externalConsent(unsupported, 'default')).allowed).toBe(false)
      expect((await externalConsent(unsupported, 'once')).allowed).toBe(true)
      const replacement = 'mx.next.test; dmarc=pass'
      const newer = await store(first, 7, 'a@new7.test', replacement)
      expect((await renderMail(newer)).verdict.verified).toBe(false)
      for (let uid = 8; uid <= 23; uid++) await store(first, uid, `a@new${uid}.test`, replacement)
      expect((await renderMail(older)).trustedReporter).toBeNull() // 17 out of 23
      await store(first, 24, 'a@new24.test', replacement)
      expect((await renderMail(newer)).verdict.verified).toBe(true) // 18 out of 24
      expect((await renderMail(older)).verdict.verified).toBe(false)
      source.read.mockResolvedValueOnce(
        Buffer.from('Authentication-Results: mx.next.test; dmarc=pass\r\nFrom: a@new7.test\r\n\r\nHello'),
      )
      expect((await inspectMail(newer)).senderVerdict).toEqual((await renderMail(newer)).verdict)
      source.read.mockResolvedValueOnce(
        Buffer.from(
          'Authentication-Results: mx.receiver.test; dmarc=pass\r\nFrom: news@shop.example\r\n\r\nHello',
        ),
      )
      expect((await inspectMail(other)).senderVerdict).toEqual(unsupported.verdict)
    })
  })
  it('excludes sent mail, drafts and junk from the Inbox sample', async () => {
    await withAccount(account.id, async () => {
      const mailbox = await inbox('me@sent.test')
      const target = await store(mailbox, 1, 'reader@one.test', pass)
      for (let uid = 2; uid <= 4; uid++) await store(mailbox, uid, `reader@s${uid}.test`, pass)
      await store(mailbox, 5, 'me@sent.test', pass)
      for (const [index, flag] of ['\\Draft', '$Junk', '\\Deleted'].entries()) {
        const id = await store(mailbox, 6 + index, `reader@flag${index}.test`, pass)
        await db()
          .prepare('UPDATE messages SET flags=? WHERE id=?')
          .run(JSON.stringify([flag]), id)
      }
      const sent = await db()
        .prepare(
          "INSERT INTO mailboxes(mail_account_id,path,name) SELECT mail_account_id,'Sent','Sent' FROM mailboxes WHERE id=? RETURNING id",
        )
        .one<{ id: number }>(mailbox)
      await store(sent.id, 1, 'reader@elsewhere.test', pass)
      expect((await renderMail(target)).trustedReporter).toBeNull()
      await store(mailbox, 9, 'reader@fifth.test', pass)
      expect((await renderMail(target)).verdict.verified).toBe(true)
    })
  })
  it('ignores a cached verified bit from before account-specific trust', async () => {
    await withAccount(account.id, async () => {
      const mailbox = await inbox('me@legacy.test')
      const target = await store(mailbox, 1, 'news@legacy.test', pass)
      await db()
        .prepare('UPDATE mail_render_cache SET sender_verdict=?::text::jsonb WHERE message_id=?')
        .run(JSON.stringify({ reporter: 'mx.receiver.test', verified: true, results: [] }), target)
      source.read.mockRejectedValueOnce(new Error('Offline'))
      const offline = await renderMail(target)
      expect(offline.html).toContain('<p>Hello')
      expect(offline.verdict.verified).toBe(false)
      expect(offline.trustedReporter).toBeNull()
      source.read.mockResolvedValueOnce(
        Buffer.from(
          'Authentication-Results: mx.next.test; dmarc=pass\r\nFrom: news@legacy.test\r\n\r\nHello',
        ),
      )
      await renderMail(target)
      for (let uid = 2; uid <= 5; uid++) {
        await store(mailbox, uid, `reader@s${uid}.test`, 'mx.next.test; none')
      }
      expect((await renderMail(target)).verdict).toMatchObject({ reporter: 'mx.next.test', verified: true })
    })
  })
  it('counts uncached messages in the newest 40 Inbox UIDs regardless of the sender date', async () => {
    await withAccount(account.id, async () => {
      const mailbox = await inbox('me@window.test')
      await db()
        .prepare(
          `INSERT INTO messages(mailbox_id,uid,date,content_hash,indexed_at)
        SELECT ?,uid,'2099-01-01',uid::text,'now' FROM generate_series(1,40) uid`,
        )
        .run(mailbox)
      const target = await store(mailbox, 41, 'news@one.test', pass)
      for (let uid = 42; uid <= 69; uid++) await store(mailbox, uid, `reader@s${uid}.test`, pass)
      expect((await renderMail(target)).trustedReporter).toBeNull()
      await store(mailbox, 70, 'reader@last.test', pass)
      expect((await renderMail(target)).verdict.verified).toBe(true)
    })
  })
})

describe('Reporter majority', () => {
  const rows = (count: number, reporter: string | null, sameDomain = false) =>
    Array.from({ length: count }, (_, i) => ({ sender: `s${i}@${sameDomain ? 'one' : i}.test`, reporter }))
  it('counts missing reports and requires independent support even for a burst', () => {
    expect(majorityReporter(rows(1, 'mx'))).toBeNull()
    expect(majorityReporter(rows(40, 'forged', true))).toBeNull()
    expect(majorityReporter([...rows(6, 'forged'), ...rows(12, null, true)])).toBeNull()
    expect(majorityReporter([...rows(2, 'forged', true), ...rows(8, 'mx')])).toBe('mx')
    expect(majorityReporter([...rows(34, 'forged', true), ...rows(6, 'mx')])).toBeNull()
  })
})
