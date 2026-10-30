import { authDb, currentAccount, digest } from '../../lib/accounts'
import { randomToken, rateLimit } from '../../lib/auth'
export default defineEventHandler(event => {
  rateLimit(event, 'personal-token', 10)
  const account = currentAccount()!
  const token = randomToken()
  authDb()
    .transaction(() => {
      authDb().prepare('DELETE FROM api_tokens WHERE account_id=?').run(account.id)
      authDb().prepare('INSERT INTO api_tokens VALUES(?,?,?)').run(digest(token), account.id, Date.now())
    })
    .immediate()
  return { token }
})
