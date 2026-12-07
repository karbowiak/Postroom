import { db } from './db'
import { accountRoleGroups } from './mail-collections'
import type { MailRole } from '../../shared/mail-folders'
// A clean copy of a message can be classified; a copy marked as junk cannot.
// Keep this shared by enqueue, worker claims, final writes and Needs Review.
export async function classificationEligibility(alias = 'm', excludedRoles: MailRole[] = ['junk']) {
  const params: number[] = []
  const clauses = [
    `NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(${alias}.flags) junk_flag WHERE lower(junk_flag.value) IN ('$junk','junk',chr(92)||'junk'))`,
  ]
  // Each account's junk mailboxes and the folders inside them; another account's folder of the same name stays eligible.
  const boxes = await db().prepare('SELECT id,mail_account_id,path,delimiter FROM mailboxes').all<{
    id: number
    mail_account_id: number | null
    path: string
    delimiter: string | null
  }>()
  const byAccount = new Map<number | null, typeof boxes>()
  for (const box of boxes) {
    if (!byAccount.has(box.mail_account_id)) byAccount.set(box.mail_account_id, [])
    byAccount.get(box.mail_account_id)!.push(box)
  }
  for (const account of await accountRoleGroups()) {
    const scoped = byAccount.get(account.mailAccountId) || []
    const delimiters = new Map(scoped.map(box => [box.path, box.delimiter || '/']))
    const roots = account.groups
      .filter(group => excludedRoles.includes(group.role))
      .flatMap(group => group.paths)
      .map(path => ({
        path,
        prefix: path + (delimiters.get(path) || '/'),
      }))
    for (const box of scoped) {
      if (roots.some(root => box.path === root.path || box.path.startsWith(root.prefix))) {
        params.push(Number(box.id))
      }
    }
  }
  if (params.length) clauses.push(`${alias}.mailbox_id NOT IN (${params.map(() => '?').join(',')})`)
  return { sql: clauses.join(' AND '), params }
}
