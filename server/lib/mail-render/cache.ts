import type { ParsedMail } from 'mailparser'
import { simpleParser } from 'mailparser'
import { domainToASCII } from 'node:url'
import { db } from '../db'
import { databaseAccountId } from '../postgres'
import { mailSource } from '../mail-fetch'
import { safeImage } from './media'
import { authenticationReport, senderVerdict, type AuthenticationReport } from './authentication'
import { trustedReporter } from './trusted-reporter'
interface CachedMail {
  html: string | null
  senderAddress: string | null
  inlineImages: Record<string, string>
  baseUrl: string | null
  report: AuthenticationReport | null
}
export type RenderMail = Awaited<ReturnType<typeof verifiedMail>>
export function senderAddress(parsed: Pick<ParsedMail, 'from'>) {
  const values = parsed.from?.value || []
  if (values.length !== 1) return null
  const address = values[0]?.address?.trim()
  const at = address?.lastIndexOf('@') ?? -1
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
  if (!address || at < 1 || address.length > 254 || /[\s\x00-\x1f<>]/.test(address)) return null
  const domain = domainToASCII(address.slice(at + 1)).toLowerCase()
  // Domain casing is normalized; the local part remains exact, with no wildcard
  // matching, plus-address stripping, display-name matching or domain-wide grant.
  return domain ? address.slice(0, at) + '@' + domain : null
}
export function cidKey(value: string) {
  try {
    return decodeURIComponent(value.replace(/^cid:/i, '')).trim().replace(/^<|>$/g, '')
  } catch {
    return ''
  }
}
export async function prepareParsedMailCache(parsed: ParsedMail): Promise<CachedMail> {
  const inlineImages: Record<string, string> = Object.create(null)
  let bytes = 0
  let count = 0
  for (const part of parsed.attachments) {
    if (
      !part.contentId ||
      !part.contentType.startsWith('image/') ||
      ++count > 40 ||
      bytes + part.content.length > 6 * 1024 * 1024
    ) {
      continue
    }
    try {
      const data = await safeImage(part.content)
      inlineImages[cidKey(part.contentId)] = data
      bytes += part.content.length
    } catch {
      /* Unsafe/oversized inline attachments stay download-only. */
    }
  }
  const rawBase = parsed.headers.get('content-base') || parsed.headers.get('content-location')
  const baseUrl = typeof rawBase === 'string' ? rawBase : null
  const html =
    typeof parsed.html === 'string' && Buffer.byteLength(parsed.html) <= 2 * 1024 * 1024 ? parsed.html : null
  const sender = senderAddress(parsed)
  const report = authenticationReport(parsed, sender)
  return { html, senderAddress: sender, inlineImages, baseUrl, report }
}
export async function storeParsedMailCache(messageId: number, cache: CachedMail) {
  await db()
    .prepare(
      `INSERT INTO mail_render_cache(message_id,html,sender_address,inline_images,base_url,sender_verdict,cached_at) VALUES(?,?,?,?,?,?::text::jsonb,?)
    ON CONFLICT(account_id,message_id) DO UPDATE SET html=excluded.html,sender_address=excluded.sender_address,inline_images=excluded.inline_images,base_url=excluded.base_url,sender_verdict=excluded.sender_verdict,cached_at=excluded.cached_at`,
    )
    .run(
      messageId,
      cache.html,
      cache.senderAddress,
      JSON.stringify(cache.inlineImages),
      cache.baseUrl,
      JSON.stringify(cache.report),
      Date.now(),
    )
  return cache
}
export async function cacheParsedMail(messageId: number, parsed: ParsedMail) {
  return await storeParsedMailCache(messageId, await prepareParsedMailCache(parsed))
}
async function cached(messageId: number): Promise<CachedMail | undefined> {
  const row = (await db()
    .prepare(
      `SELECT html,sender_address,inline_images,base_url,
         CASE WHEN jsonb_exists(sender_verdict,'authservId') THEN sender_verdict
              WHEN sender_verdict->>'reporter' IS NULL THEN '{"authservId":null,"results":[]}'::jsonb
         END AS sender_verdict
       FROM mail_render_cache WHERE message_id=?`,
    )
    .get(messageId)) as {
    html: string | null
    sender_address: string | null
    inline_images: string
    base_url: string | null
    sender_verdict: string | null
  } | null
  return row
    ? {
        html: row.html,
        senderAddress: row.sender_address,
        inlineImages: JSON.parse(row.inline_images),
        baseUrl: row.base_url,
        report: row.sender_verdict ? (JSON.parse(row.sender_verdict) as AuthenticationReport) : null,
      }
    : undefined
}
const pending = new Map<string, Promise<CachedMail>>()
async function loadMail(messageId: number) {
  const message = (await db().prepare('SELECT size FROM messages WHERE id=?').get(messageId)) as {
    size: number
  } | null
  if (!message) throw new Error('Message not found')
  const existing = await cached(messageId)
  if (existing?.report) return existing
  if (message.size > 50 * 1024 * 1024) {
    if (existing) return existing
    throw new Error('This message is too large for HTML rendering; use its text view.')
  }
  const key = `${databaseAccountId()}:${messageId}`
  if (pending.has(key)) return pending.get(key)!
  const work = (async () => {
    try {
      const parsed = await simpleParser(await mailSource(messageId), {
        skipTextToHtml: true,
        skipImageLinks: true,
      })
      return await cacheParsedMail(messageId, parsed)
    } catch (error) {
      // Older caches hold a decision made before the account's reporter was checked.
      // Preserve their HTML offline, but never use that decision or count it as evidence.
      if (existing) return existing
      throw error
    }
  })()
  pending.set(key, work)
  try {
    return await work
  } finally {
    pending.delete(key)
  }
}
export async function verifiedMail(messageId: number, { report, ...mail }: CachedMail) {
  const trustedId = await trustedReporter(messageId)
  return { ...mail, trustedReporter: trustedId, verdict: senderVerdict(report, trustedId) }
}
export async function renderMail(messageId: number) {
  return verifiedMail(messageId, await loadMail(messageId))
}
/**
 * Whether this render may load remote content. A saved grant names a From address, which anyone can
 * write, so it applies only when the receiving server verified the sender. Allow once always works.
 */
export async function externalConsent(mail: RenderMail, external: 'default' | 'once') {
  const alwaysAllowed = await senderAllowed(mail.senderAddress)
  const senderVerified = mail.verdict.verified
  return { alwaysAllowed, senderVerified, allowed: (alwaysAllowed && senderVerified) || external === 'once' }
}
export async function senderAllowed(address: string | null) {
  return (
    !!address &&
    !!(await db().prepare('SELECT 1 FROM mail_sender_permissions WHERE sender_address=?').get(address))
  )
}
export async function setSenderAllowed(address: string, allow: boolean) {
  if (allow) {
    await db()
      .prepare(
        'INSERT INTO mail_sender_permissions(sender_address,created_at) VALUES(?,?) ON CONFLICT DO NOTHING',
      )
      .run(address, Date.now())
  } else {
    await db().prepare('DELETE FROM mail_sender_permissions WHERE sender_address=?').run(address)
  }
}
