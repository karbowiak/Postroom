import { z } from 'zod'
import { currentAccount } from '../../../lib/accounts'
import { publicUrl } from '../../../lib/config'
import { createInvite } from '../../../lib/users'
import { recordAudit } from '../../../lib/audit'
/** The link is shown once; only its hash is stored. */
export default defineEventHandler(async event => {
  const input = validateInput(
    z.object({
      email: z.union([z.email(), z.literal('')]).optional(),
      role: z.enum(['admin', 'user']).default('user'),
      days: z.number().int().min(1).max(30).default(7),
      note: z.string().trim().max(200).default(''),
    }),
    await readBody(event),
  )
  const actor = (await currentAccount())!.id
  const { token, expiresAt } = await createInvite(actor, input)
  await recordAudit(
    actor,
    'invite.create',
    null,
    `${input.email || 'Anyone with the link'} · ${input.role === 'admin' ? 'Administrator' : 'Member'}`,
  )
  return { url: `${publicUrl}/login?invite=${encodeURIComponent(token)}`, expiresAt }
})
