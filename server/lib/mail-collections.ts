import { db } from './db'
import { mailPreferences } from './mail-preferences'
import { resolveMailRoles, type MailRoleGroup, type RoleMailbox } from '../../shared/mail-folders'
export async function mailRoleGroups(boxes?: RoleMailbox[]): Promise<MailRoleGroup[]> {
  return resolveMailRoles(
    boxes ||
      ((await db()
        .prepare(
          `SELECT b.path,b.name,b.special_use,b.selectable,b.delimiter,b.indexed_count AS indexed,b.unread_count AS unread FROM mailboxes b`,
        )
        .all<RoleMailbox>()) as RoleMailbox[]),
    (await mailPreferences()).folders,
  )
}
export async function rolePaths(role: MailRoleGroup['role']) {
  return (await mailRoleGroups()).find(group => group.role === role)!.paths
}
