import { simpleParser } from 'mailparser'
import { renderDocument } from './mail-render/document'
import { cacheParsedMail } from './mail-render/cache'
import { mailSource } from './mail-fetch'
export { mailSource } from './mail-fetch'
export async function inspectMail(id: number) {
  const source = await mailSource(id)
  const parsed = await simpleParser(source, { skipTextToHtml: true, skipImageLinks: true })
  const mail = await cacheParsedMail(id, parsed)
  const safe = await renderDocument(mail, false)
  return {
    headers: parsed.headerLines.map(h => h.line).join('\r\n'),
    html: mail.html || '',
    sanitizedHtml: safe.document || '',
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
