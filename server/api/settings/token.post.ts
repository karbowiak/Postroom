import { z } from 'zod'
import { readScopes } from '../../lib/mcp-scopes'
import { authDb, currentAccount, digest } from '../../lib/accounts'
import { randomToken, rateLimit } from '../../lib/auth'
export default defineEventHandler(async event => {
  await rateLimit(event, 'personal-token', 10)
  const account = (await currentAccount())!
  const input = validateInput(
    z
      .object({
        write: z.boolean().default(false),
        send: z.boolean().default(false),
        calendarWrite: z.boolean().default(false),
        contactsWrite: z.boolean().default(false),
      })
      .strict(),
    (await readBody(event)) || {},
  )
  const scopes = [
    ...readScopes,
    ...(input.write || input.send ? ['mail.write'] : []),
    ...(input.send ? ['mail.send'] : []),
    ...(input.calendarWrite ? ['calendar.write'] : []),
    ...(input.contactsWrite ? ['contacts.write'] : []),
  ]
  const token = randomToken()
  await authDb()
    .transaction(async () => {
      await authDb().prepare('DELETE FROM api_tokens WHERE account_id=?').run(account.id)
      await authDb()
        .prepare('INSERT INTO api_tokens(token_hash,account_id,created_at,scopes) VALUES(?,?,?,?)')
        .run(digest(token), account.id, Date.now(), scopes.join(' '))
    })
    .immediate()
  return { token, scopes }
})
