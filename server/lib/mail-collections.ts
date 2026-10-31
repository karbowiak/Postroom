import { db } from './db'
import { mailPreferences } from './mail-preferences'
import { resolveMailRoles, type MailRoleGroup, type RoleMailbox } from '../../shared/mail-folders'
export function mailRoleGroups(boxes?: RoleMailbox[]): MailRoleGroup[] {
  return resolveMailRoles(
    boxes ||
      (db()
        .prepare(
          `SELECT b.path,b.name,b.special_use,b.selectable,b.delimiter,COUNT(m.id) AS indexed,coalesce(sum(instr(m.flags,?)=0),0) AS unread FROM mailboxes b LEFT JOIN messages m ON m.mailbox_id=b.id GROUP BY b.id`,
        )
        .all(JSON.stringify('\\Seen')) as RoleMailbox[]),
    mailPreferences().folders,
  )
}
export function rolePaths(role: MailRoleGroup['role']) {
  return resolveMailRoles(
    db().prepare('SELECT path,name,special_use,selectable,delimiter FROM mailboxes').all() as RoleMailbox[],
    mailPreferences().folders,
  ).find(group => group.role === role)!.paths
}
