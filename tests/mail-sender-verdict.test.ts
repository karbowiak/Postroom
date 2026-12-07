import { describe, expect, it, vi } from 'vitest'
import type { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import { authenticationReport, senderVerdict } from '../server/lib/mail-render/authentication'
import {
  createMailAccount,
  updateMailAccount,
  withMailAccount,
  type MailAccount,
} from '../server/lib/mail-accounts'
import { syncMailbox } from '../server/lib/mail'
import { changeMailReporter, mailReporterStatus } from '../server/lib/mail-render/trusted-reporter'
import { reporterConsensus } from '../server/lib/mail-render/reporter-consensus'
import {
  recordInboundReporter,
  recordReporterImport,
  reporterObservationTtl,
  sourceDigest,
} from '../server/lib/mail-render/reporter-observations'
import {
  cacheParsedMail,
  externalConsent,
  renderMail,
  setSenderAllowed,
  senderAddress,
} from '../server/lib/mail-render/cache'
import { createTestAccount } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, transaction } from '../server/lib/db'
import { inspectMail } from '../server/lib/mail-source'

const rawMessage = (from: string, ...headers: string[]) =>
  Buffer.from(
    `${headers.map(header => `Authentication-Results: ${header}\r\n`).join('')}From: ${from}\r\nMIME-Version: 1.0\r\nContent-Type: text/html\r\n\r\n<p>Hello<img src="https://assets.example.test/x.png"></p>`,
  )
const message = (from: string, ...headers: string[]) =>
  simpleParser(rawMessage(from, ...headers), { skipImageLinks: true, skipTextToHtml: true })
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
  it('accepts a receiver DMARC pass or a DKIM pass for the exact From domain', async () => {
    expect(
      (await verdict('news@shop.example', 'mx.test; dmarc=pass header.from=shop.example')).verified,
    ).toBe(true)
    expect((await verdict('news@shop.example', 'mx.test; dmarc=pass')).verified).toBe(true)
    expect((await verdict('news@shop.example', 'mx.test; dkim=pass header.d=shop.example')).verified).toBe(
      true,
    )
  })
  it('does not verify on SPF alone, an unaligned DKIM pass, a misaligned DMARC pass or no report', async () => {
    for (const header of [
      'mx.test; dkim=pass header.d=mail.shop.example',
      'mx.test; dkim=pass header.i=@shop.example',
      'mx.test; dmarc=pass header.from=',
      'mx.test; dmarc=pass header.from=shop.example; dmarc=fail header.from=shop.example',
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
})

const source = vi.hoisted(() => ({ read: vi.fn<() => Promise<Buffer>>() }))
vi.mock('../server/lib/mail-fetch', () => ({ mailSource: source.read }))

async function folder(service: MailAccount, path: string, specialUse: string | null = null) {
  return (
    await db()
      .prepare('INSERT INTO mailboxes(mail_account_id,path,name,special_use) VALUES(?,?,?,?)')
      .run(service.id, path, path, specialUse)
  ).lastInsertRowid
}
async function mailAccount(email: string) {
  const service = await createMailAccount({
    label: '',
    email,
    user: email,
    host: '127.0.0.1',
    port: 1,
    security: 'tls',
    password: '',
  })
  return { service, inbox: await folder(service, 'INBOX') }
}
async function store(box: number, uid: number, raw: Buffer, inbound?: MailAccount) {
  const digest = sourceDigest(raw)
  const { lastInsertRowid: id } = await db()
    .prepare(
      "INSERT INTO messages(mailbox_id,uid,subject,date,text,content_hash,indexed_at) VALUES(?,?,'Grant','now','Hello',?,'now')",
    )
    .run(box, uid, digest)
  const parsed = await simpleParser(raw)
  await cacheParsedMail(id, parsed, digest)
  if (inbound) {
    const sender = senderAddress(parsed)
    await transaction(() =>
      recordInboundReporter(
        inbound,
        { digest, received: new Date(), flags: undefined },
        {
          sender,
          reporter: authenticationReport(parsed, sender).authservId,
        },
      ),
    )
  }
  return id
}

const receiver = 'mx.receiver.test'
const pass = receiver + '; dmarc=pass'
const replacement = 'mx.new.test'
const otherPass = replacement + '; dmarc=pass'
const sender = 'news@shop.example'

describe('Saved sender grants', async () => {
  const account = await createTestAccount({
    host: '127.0.0.1',
    port: 1,
    user: 'render-verdict@example.test',
    password: '',
  })

  it('learns incoming deliveries and keeps the decision after Inbox is emptied', async () => {
    await withAccount(account.id, async () => {
      const { service, inbox } = await mailAccount('inbox@grants.test')
      const archive = await folder(service, 'Archive', '\\Archive')
      const raw = rawMessage(sender, pass)
      const deliveries = new Map<number, Buffer>()
      const client = {
        mailbox: { uidValidity: 1n, exists: 0 },
        getMailboxLock: async () => ({ release() {} }),
        search: async () => [...deliveries.keys()],
        async *fetch(request: number[] | string) {
          for (const uid of typeof request === 'string' ? deliveries.keys() : request) {
            yield { uid, source: deliveries.get(uid), internalDate: new Date(), flags: new Set(['\\Seen']) }
          }
        },
      }
      const sync = () => withMailAccount(service, () => syncMailbox(client as unknown as ImapFlow, 'INBOX'))
      await sync()
      // Same raw bytes copied to another UID supply one observation.
      deliveries.set(1, raw).set(2, raw)
      for (let uid = 3; uid <= 6; uid++) deliveries.set(uid, rawMessage(`news@sender${uid}.test`, pass))
      client.mailbox.exists = deliveries.size
      await sync()
      await setSenderAllowed(sender, true)
      expect(await mailReporterStatus(service.id)).toMatchObject({
        source: 'inbox-arrivals',
        evidence: { messages: 5, domains: 5, id: receiver },
      })
      // A server-side move can be indexed as a fresh local row.
      await db().prepare('DELETE FROM messages WHERE mailbox_id=?').run(inbox)
      const moved = await store(archive, 7, raw)
      const checked = await renderMail(moved)
      expect((await externalConsent(checked, 'default')).allowed).toBe(true)
      expect(checked.senderNotice).toBeNull()
      source.read.mockResolvedValueOnce(raw)
      expect((await inspectMail(moved)).senderVerdict).toEqual(checked.verdict)
    })
  })

  it('uses history only as an opt-in suggestion and keeps imports blocked with a pin', async () => {
    await withAccount(account.id, async () => {
      const { service, inbox } = await mailAccount('archive@grants.test')
      const archive = await folder(service, 'Archive', '\\Archive')
      const filed = await folder(service, 'Receipts')
      const junk = await folder(service, 'Custom junk', '\\Junk')
      await setSenderAllowed(sender, true)
      const target = await store(archive, 1, rawMessage(sender, pass))
      await store(filed, 1, rawMessage(sender, pass))
      await store(junk, 1, rawMessage('junk@sender.test', otherPass))
      for (let uid = 2; uid <= 5; uid++) await store(filed, uid, rawMessage(`a@sender${uid}.test`, pass))
      expect(await mailReporterStatus(service.id)).toMatchObject({
        activeId: null,
        history: null,
        reason: 'insufficient-mail',
      })
      expect(await changeMailReporter(service.id, { action: 'history', enabled: true })).toMatchObject({
        activeId: null,
        evidence: { messages: 0 },
        history: { id: receiver, messages: 5, domains: 5 },
      })
      expect(await changeMailReporter(service.id, { action: 'pin', id: receiver })).toMatchObject({
        activeId: receiver,
        source: 'manual',
      })
      const importRaw = rawMessage('a@append.test', pass)
      await recordReporterImport(service.id, importRaw)
      const appended = await store(inbox, 1, importRaw, service)
      const fresh = await store(inbox, 2, rawMessage(sender, pass + ' header.from=shop.example'), service)
      for (const id of [target, appended]) {
        const rendered = await renderMail(id)
        expect(rendered.senderNotice).toBe('unknown-delivery')
        expect((await externalConsent(rendered, 'default')).allowed).toBe(false)
        expect((await externalConsent(rendered, 'once')).allowed).toBe(true)
      }
      expect((await externalConsent(await renderMail(fresh), 'default')).allowed).toBe(true)
    })
  })

  it('blocks conflicting or changed IDs and expires a pin, across connected account changes', async () => {
    await withAccount(account.id, async () => {
      const { service, inbox } = await mailAccount('changing@grants.test')
      const second = await mailAccount('separate@grants.test')
      const raw = rawMessage(sender, pass)
      const first = await store(inbox, 1, raw, service)
      const elsewhere = await store(second.inbox, 1, raw)
      for (let uid = 2; uid <= 5; uid++) {
        await store(inbox, uid, rawMessage(`a@old${uid}.test`, pass), service)
      }
      expect((await renderMail(first)).verdict.verified).toBe(true)
      expect((await renderMail(elsewhere)).senderNotice).toBe('insufficient-mail')
      for (let uid = 6; uid <= 10; uid++) {
        await store(inbox, uid, rawMessage(`a@new${uid}.test`, otherPass), service)
      }
      expect((await renderMail(first)).senderNotice).toBe('conflicting')
      for (let uid = 11; uid <= 20; uid++) {
        await store(inbox, uid, rawMessage(`a@new${uid}.test`, otherPass), service)
      }
      expect(await mailReporterStatus(service.id)).toMatchObject({
        reason: 'confirmation-required',
        activeId: null,
        evidence: { id: replacement },
      })
      await changeMailReporter(service.id, { action: 'pin', id: replacement })
      expect((await renderMail(first)).senderNotice).toBe('different-reporter')
      await db()
        .prepare('UPDATE mail_reporter_state SET expires_at=0,pin_expires_at=? WHERE mail_account_id=?')
        .run(Date.now() - 1, service.id)
      expect((await renderMail(first)).senderNotice).toBe('pin-expired')
      await updateMailAccount(service, { host: 'mail.changed.test' })
      expect(await mailReporterStatus(service.id)).toMatchObject({
        activeId: null,
        pinnedId: null,
        evidence: { messages: 0 },
      })
    })
  })

  it('requires a current matching report and a domain pass on every render', async () => {
    await withAccount(account.id, async () => {
      const { service, inbox } = await mailAccount('verdicts@grants.test')
      await changeMailReporter(service.id, { action: 'pin', id: receiver })
      await setSenderAllowed(sender, true)
      const cases = [
        [rawMessage(sender), 'missing-report'],
        [rawMessage(sender, receiver + '; dmarc=fail', pass), 'domain-failed'],
        [rawMessage(sender, otherPass, pass), 'different-reporter'],
      ] as const
      for (const [index, [raw, reason]] of cases.entries()) {
        const id = await store(inbox, index + 1, raw, index === 2 ? undefined : service)
        const rendered = await renderMail(id)
        expect(rendered.senderNotice).toBe(reason)
        expect((await externalConsent(rendered, 'default')).allowed).toBe(false)
        expect((await externalConsent(rendered, 'once')).allowed).toBe(true)
      }
      const expired = await store(inbox, 4, rawMessage(sender, pass), service)
      await db()
        .prepare('UPDATE mail_reporter_observations SET observed_at=? WHERE mail_account_id=?')
        .run(Date.now() - reporterObservationTtl - 1, service.id)
      expect((await renderMail(expired)).senderNotice).toBe('unknown-delivery')
      await db()
        .prepare('UPDATE mail_render_cache SET sender_verdict=?::text::jsonb WHERE message_id=?')
        .run(JSON.stringify({ reporter: receiver, verified: true, results: [] }), expired)
      source.read.mockRejectedValueOnce(new Error('Offline'))
      const offline = await renderMail(expired)
      expect(offline.html).toContain('<p>Hello')
      expect(offline.verdict.verified).toBe(false)
    })
  })
})

it('counts silence and requires support across independent sender domains', () => {
  const rows = (count: number, reporter: string | null, sameDomain = false) =>
    Array.from({ length: count }, (_, i) => ({ sender: `s${i}@${sameDomain ? 'one' : i}.test`, reporter }))
  expect(reporterConsensus([]).reason).toBe('insufficient-mail')
  expect(reporterConsensus(rows(40, receiver, true)).reason).toBe('insufficient-domains')
  expect(
    reporterConsensus([...rows(6, receiver), ...Array(3).fill({ sender: null, reporter: null })]).reason,
  ).toBe('insufficient-reports')
  expect(reporterConsensus([...rows(6, receiver), ...rows(2, null, true)]).evidence.id).toBe(receiver)
  expect(reporterConsensus([...rows(2, replacement, true), ...rows(8, receiver)]).evidence.id).toBe(receiver)
  expect(reporterConsensus([...rows(34, replacement, true), ...rows(6, receiver)]).reason).toBe('conflicting')
})
