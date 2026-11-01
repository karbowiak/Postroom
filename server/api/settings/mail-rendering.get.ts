import { db } from '../../lib/db'
export default defineEventHandler(async () => ({
  senders: (await db()
    .prepare(
      'SELECT sender_address AS address,created_at AS "createdAt" FROM mail_sender_permissions ORDER BY sender_address',
    )
    .all()) as {
    address: string
    createdAt: number
  }[],
}))
