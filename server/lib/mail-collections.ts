import { db } from './db'
import { listMailAccounts } from './mail-accounts'
import {
  mailRoleLabels,
  mailRoles,
  resolveMailRoles,
  type MailRoleGroup,
  type RoleMailbox,
} from '../../shared/mail-folders'

type AccountMailbox = RoleMailbox & { mail_account_id?: number | null }
/**
 * The unified special mailboxes (Sent, Junk, Trash…) across every mail account. Each account's folders
 * are resolved with its own saved choices and special-use flags, then merged per role.
 */
export async function mailRoleGroups(boxes?: AccountMailbox[]): Promise<MailRoleGroup[]> {
  const all =
    boxes ||
    (await db()
      .prepare(
        `SELECT b.mail_account_id,b.path,b.name,b.special_use,b.selectable,b.delimiter,b.indexed_count AS indexed,b.unread_count AS unread FROM mailboxes b`,
      )
      .all<AccountMailbox>())
  const accounts = await listMailAccounts()
  const byAccount = new Map<number | null, AccountMailbox[]>()
  for (const box of all) {
    const key = box.mail_account_id ?? null
    byAccount.set(key, [...(byAccount.get(key) || []), box])
  }
  const resolved = [...byAccount].map(([id, list]) =>
    resolveMailRoles(list, accounts.find(account => account.id === id)?.folders || {}),
  )
  return mailRoles.map((role, index) => {
    const groups = resolved.map(groupsOfAccount => groupsOfAccount[index]!)
    return {
      role,
      label: mailRoleLabels[role],
      path: groups.find(group => group.path)?.path || null,
      paths: [...new Set(groups.flatMap(group => group.paths))],
      count: groups.reduce((sum, group) => sum + group.count, 0),
      unread: groups.reduce((sum, group) => sum + group.unread, 0),
    }
  })
}
export async function rolePaths(role: MailRoleGroup['role']) {
  return (await mailRoleGroups()).find(group => group.role === role)!.paths
}
