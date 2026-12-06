import { afterAll, describe, expect, it } from 'vitest'
import { simpleParser } from 'mailparser'
import { aligned, senderVerdict } from '../server/lib/mail-render/authentication'
import {
  cacheParsedMail,
  externalConsent,
  renderMail,
  setSenderAllowed,
} from '../server/lib/mail-render/cache'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { withAccount } from '../server/lib/account-context'
import { db, hash } from '../server/lib/db'

const message = (from: string, ...headers: string[]) =>
  simpleParser(
    `${headers.map(header => `Authentication-Results: ${header}\r\n`).join('')}From: ${from}\r\nMIME-Version: 1.0\r\nContent-Type: text/html\r\n\r\n<p>Hello<img src="https://assets.example.test/x.png"></p>`,
    { skipImageLinks: true, skipTextToHtml: true },
  )
const verdict = async (from: string, ...headers: string[]) => {
  const parsed = await message(from, ...headers)
  return senderVerdict(parsed, /<([^>]+)>|(\S+@\S+)/.exec(from)!.slice(1).find(Boolean)!)
}

describe('Sender verdict from the receiving server', () => {
  it('reads only the topmost Authentication-Results header', async () => {
    // The receiving server prepends its report; the sender's forged pass sits below it.
    const forged = await verdict(
      'news@shop.example',
      'mx.receiver.test; spf=fail smtp.mailfrom=attacker.example; dkim=none; dmarc=fail header.from=shop.example',
      'mx.google.com; spf=pass smtp.mailfrom=shop.example; dkim=pass header.d=shop.example; dmarc=pass header.from=shop.example',
    )
    expect(forged).toEqual({
      reporter: 'mx.receiver.test',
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
    expect(senderVerdict(await message('news@shop.example', 'mx.test; dmarc=pass'), null).verified).toBe(
      false,
    )
  })
  it('handles folding, comments, quoted values, method versions and internationalized domains', async () => {
    const result = await verdict(
      'Läden <news@bücher.example>',
      'mx.test 1;\r\n\tdkim/1=pass (2048-bit key; unprotected) header.d="xn--bcher-kva.example" header.s=one;\r\n dmarc=PASS (p=reject; dis=none) header.from=BÜCHER.example',
    )
    expect(result.results).toEqual([
      { method: 'dkim', result: 'pass', domain: 'xn--bcher-kva.example', aligned: true },
      { method: 'dmarc', result: 'pass', domain: 'xn--bcher-kva.example', aligned: true },
    ])
    expect(result.verified).toBe(true)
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

describe('Saved sender grants', async () => {
  const account = await createTestAccount({
    host: '127.0.0.1',
    port: 1,
    user: 'render-verdict@example.test',
    password: 'fixture',
  })
  afterAll(() => withAccount(account.id, () => undefined))
  it('apply only to verified mail, while Allow once works for any message', async () => {
    await withAccount(account.id, async () => {
      const mailbox = Number(
        (
          await db()
            .prepare("INSERT INTO mailboxes(mail_account_id,path,name) VALUES(?,'INBOX','Inbox')")
            .run(await testMailAccountId())
        ).lastInsertRowid,
      )
      const store = async (uid: number, ...headers: string[]) => {
        const id = Number(
          (
            await db()
              .prepare(
                "INSERT INTO messages(mailbox_id,uid,subject,date,text,content_hash,indexed_at) VALUES(?,?,'Grant','now','Hello',?,'now')",
              )
              .run(mailbox, uid, hash(`grant-${uid}`))
          ).lastInsertRowid,
        )
        await cacheParsedMail(id, await message('news@shop.example', ...headers))
        return renderMail(id)
      }
      const verified = await store(1, 'mx.receiver.test; dmarc=pass header.from=shop.example')
      const failed = await store(2, 'mx.receiver.test; dmarc=fail header.from=shop.example')
      const forged = await store(3, 'mx.receiver.test; dmarc=none', 'mx.google.com; dmarc=pass')
      const silent = await store(4)
      expect(verified.verdict).toMatchObject({ reporter: 'mx.receiver.test', verified: true })
      for (const mail of [verified, failed, forged, silent]) {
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
      for (const mail of [failed, forged, silent]) {
        expect(await externalConsent(mail, 'default')).toEqual({
          alwaysAllowed: true,
          senderVerified: false,
          allowed: false,
        })
        expect((await externalConsent(mail, 'once')).allowed).toBe(true)
      }
    })
  })
})
