import { z } from 'zod'
import { renderMail, externalConsent } from '../../../lib/mail-render/cache'
import { issueFrame } from '../../../lib/mail-render/frame-delivery'
import { renderDocument } from '../../../lib/mail-render/document'
import { appearanceSettings } from '../../../lib/appearance'
import { rateLimit } from '../../../lib/auth'
import { currentAccount } from '../../../lib/accounts'
import { safeError } from '../../../lib/db'
export default defineEventHandler(async event => {
  const id = positiveIntegerParam(event)
  const input = validateInput(
    z.object({ external: z.enum(['default', 'once']).default('default') }).strict(),
    (await readBody(event)) || {},
  )
  const account = (await currentAccount())!
  await rateLimit(event, `mail-render:${account.id}`, 240)
  try {
    const mail = await renderMail(id)
    const { alwaysAllowed, senderVerified, allowed } = await externalConsent(mail, input.external)
    // Colours come from the stored scheme ids, never from the request.
    const appearance = await appearanceSettings()
    // security middleware validates Origin, including the localhost/127.0.0.1 alias.
    const { document, ...metadata } = await renderDocument(
      mail,
      allowed,
      {
        dark: appearance.schemeDark,
        light: appearance.schemeLight,
      },
      getHeader(event, 'origin'),
    )
    return {
      ...metadata,
      frameUrl: document
        ? issueFrame({
            accountId: account.id,
            sessionHash: event.context.sessionHash,
            messageId: id,
            document,
            external: allowed,
          })
        : null,
      senderAddress: mail.senderAddress,
      alwaysAllowed,
      trustedReporter: mail.trustedReporter,
      senderNotice: mail.senderNotice,
      replyAddresses: mail.replyAddresses ?? null,
      senderVerified,
      externalAllowed: allowed,
    }
  } catch (error) {
    if (isError(error)) throw error
    throw createError({ statusCode: 400, message: safeError(error) })
  }
})
