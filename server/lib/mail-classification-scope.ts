import { db } from './db'
import { accountRoleGroups } from './mail-collections'
// A clean copy of a message can be classified; a copy marked as junk cannot.
// Keep this shared by enqueue, worker claims, final writes and Needs Review.
export async function classificationEligibility(alias = 'm') {
  const params: number[] = []
  const clauses = [
    `NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(${alias}.flags) junk_flag WHERE lower(junk_flag.value) IN ('$junk','junk',chr(92)||'junk'))`,
  ]
  // Each account's junk mailboxes and the folders inside them; another account's folder of the same name stays eligible.
  const boxes = (await db().prepare('SELECT id,mail_account_id,path,delimiter FROM mailboxes').all()) as {
    id: number
    mail_account_id: number | null
    path: string
    delimiter: string | null
  }[]
  for (const account of await accountRoleGroups()) {
    const roots = account.groups.find(group => group.role === 'junk')!.paths
    for (const box of boxes) {
      if ((box.mail_account_id == null ? null : Number(box.mail_account_id)) !== account.mailAccountId) {
        continue
      }
      const prefix = (root: string) => root + (boxes.find(other => other.path === root)?.delimiter || '/')
      if (roots.some(root => box.path === root || box.path.startsWith(prefix(root)))) {
        params.push(Number(box.id))
      }
    }
  }
  if (params.length) clauses.push(`${alias}.mailbox_id NOT IN (${params.map(() => '?').join(',')})`)
  return { sql: clauses.join(' AND '), params }
}
