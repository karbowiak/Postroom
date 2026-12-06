import { bundleCounts } from './tags'
import { db } from './db'
import { listMailAccounts } from './mail-accounts'
import {
  mailRoleLabels,
  mailRoles,
  resolveMailRoles,
  type MailRole,
  type MailRoleGroup,
  type RoleMailbox,
} from '../../shared/mail-folders'

type AccountMailbox = RoleMailbox & { id: number; mail_account_id?: number | null }
/** A special mailbox with the cached mailboxes behind it, so queries never match a path in another account. */
export type ResolvedRoleGroup = MailRoleGroup & { ids: number[] }

/**
 * Each account's special mailboxes (Sent, Junk, Trash…), resolved with its own saved choices and
 * special-use flags. Two accounts can name folders alike, so the result carries mailbox ids.
 */
export async function accountRoleGroups(boxes?: AccountMailbox[]) {
  const all =
    boxes ||
    (await db()
      .prepare(
        `SELECT b.id,b.mail_account_id,b.path,b.name,b.special_use,b.selectable,b.delimiter,b.indexed_count AS indexed,b.unread_count AS unread FROM mailboxes b ORDER BY b.path,b.id`,
      )
      .all<AccountMailbox>())
  const accounts = await listMailAccounts()
  const byAccount = new Map<number | null, AccountMailbox[]>()
  for (const box of all) {
    const key = box.mail_account_id == null ? null : Number(box.mail_account_id)
    byAccount.set(key, [...(byAccount.get(key) || []), box])
  }
  return [...byAccount].map(([mailAccountId, list]) => ({
    mailAccountId,
    groups: resolveMailRoles(list, accounts.find(account => account.id === mailAccountId)?.folders || {}).map(
      (group): ResolvedRoleGroup => ({
        ...group,
        ids: list.filter(box => group.paths.includes(box.path)).map(box => Number(box.id)),
      }),
    ),
  }))
}
/** The unified special mailboxes across every mail account, or one account's when given. */
export async function mailRoleGroups(boxes?: AccountMailbox[], mailAccountId?: number) {
  const resolved = (await accountRoleGroups(boxes)).filter(
    account => !mailAccountId || account.mailAccountId === mailAccountId,
  )
  return mailRoles.map((role, index): ResolvedRoleGroup => {
    const groups = resolved.map(account => account.groups[index]!)
    return {
      role,
      label: mailRoleLabels[role],
      path: groups.find(group => group.path)?.path || null,
      paths: [...new Set(groups.flatMap(group => group.paths))],
      ids: groups.flatMap(group => group.ids),
      count: groups.reduce((sum, group) => sum + group.count, 0),
      unread: groups.reduce((sum, group) => sum + group.unread, 0),
    }
  })
}
/** The mailboxes behind a special mailbox, across accounts or within one. */
export async function roleMailboxIds(role: MailRole, mailAccountId?: number) {
  return (await mailRoleGroups(undefined, mailAccountId)).find(group => group.role === role)!.ids
}

export async function collectionBundleCounts(input: {
  collection?: MailRole
  folder?: string
  mailAccountId?: number
}) {
  if (!input.collection) {
    return await bundleCounts({ folder: input.folder, mailAccountId: input.mailAccountId })
  }
  return await bundleCounts({
    mailboxIds: await roleMailboxIds(input.collection, input.mailAccountId),
    excludeDraftCopies: input.collection === 'drafts' || input.collection === 'outbox',
  })
}
