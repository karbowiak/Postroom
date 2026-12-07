import { simpleParser } from 'mailparser'
import { renderDocument, outputBudget } from './mail-render/document'
import { cacheParsedMail, verifiedMail } from './mail-render/cache'
import { mailSource } from './mail-fetch'
import { sourceDigest } from './mail-render/reporter-observations'
export { mailSource } from './mail-fetch'
// The budget parameter exists for tests; the inspector uses the reader's limit.
export async function inspectMail(id: number, budget = outputBudget) {
  const source = await mailSource(id)
  const parsed = await simpleParser(source, { skipTextToHtml: true, skipImageLinks: true })
  const mail = await verifiedMail(id, await cacheParsedMail(id, parsed, sourceDigest(source)))
  const safe = await renderDocument(mail, false, {}, undefined, budget)
  return {
    headers: parsed.headerLines.map(h => h.line).join('\r\n'),
    html: mail.html || '',
    sanitizedHtml: safe.document || '',
    /** Why the safe document is empty, as in the reader. */
    sanitizedFallback: safe.fallback,
    /** The receiving server's report, the same verdict that gates a saved sender grant. */
    senderVerdict: mail.verdict,
    authenticationReport: mail.report,
    senderNotice: mail.senderNotice,
    text: parsed.text || '',
    messageId: parsed.messageId || null,
    attachments: parsed.attachments.map(a => ({
      filename: a.filename || 'attachment',
      contentType: a.contentType,
      size: a.size,
      cid: a.contentId || null,
      disposition: a.contentDisposition,
    })),
    externalCount: safe.externalCount,
    omittedResources: safe.failed,
  }
}
