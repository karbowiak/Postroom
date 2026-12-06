const queueRoles = ['drafts', 'outbox'] as const
const folderRoles = ['sent', 'junk', 'trash', 'archive'] as const
export const mailRoles = [...queueRoles, ...folderRoles] as const
// The published MCP schemas list folder roles first. The sidebar lists the queues first.
export const mailCollectionNames = [...folderRoles, ...queueRoles] as const
export type MailRole = (typeof mailRoles)[number]
export type MailCollection = Exclude<MailRole, 'drafts' | 'outbox'>
export const mailRoleLabels: Record<MailRole, string> = {
  drafts: 'Drafts',
  outbox: 'Outbox',
  sent: 'Sent',
  junk: 'Junk',
  trash: 'Deleted',
  archive: 'Archive',
}
export interface RoleMailbox {
  path: string
  name: string
  selectable?: number | boolean
  special_use?: string | null
  delimiter?: string
  indexed?: number
  unread?: number
}
export interface MailRoleGroup {
  role: MailRole
  label: string
  path: string | null
  paths: string[]
  count: number
  unread: number
}
const aliases: Record<MailRole, string[]> = {
  drafts: ['draft', 'drafts'],
  outbox: ['outbox'],
  sent: ['sent', 'sentitems', 'sentmessages', 'sentmail'],
  junk: ['junk', 'junkmail', 'spam'],
  trash: ['trash', 'bin', 'deleted', 'deleteditems', 'deletedmessages'],
  archive: ['archive', 'archives'],
}
const flags: Record<MailRole, string> = {
  drafts: '\\drafts',
  outbox: '\\outbox',
  sent: '\\sent',
  junk: '\\junk',
  trash: '\\trash',
  archive: '\\archive',
}
/** SPECIAL-USE and saved destinations take precedence over root-folder aliases. */
export function resolveMailRoles(
  boxes: RoleMailbox[],
  overrides: Partial<Record<MailRole, string>> = {},
): MailRoleGroup[] {
  return mailRoles.map(role => {
    const matches = boxes.filter(box => {
      if (box.selectable === false || box.selectable === 0) return false
      if (box.path === overrides[role]) return true
      if (box.special_use) return box.special_use.toLowerCase() === flags[role]
      const root = !box.path.includes(box.delimiter || '/')
      return root && aliases[role].includes(box.path.toLowerCase().replace(/[\s_-]/g, ''))
    })
    const primary =
      matches.find(box => box.path === overrides[role]) ||
      matches.find(box => box.special_use?.toLowerCase() === flags[role]) ||
      matches[0]
    return {
      role,
      label: mailRoleLabels[role],
      path: primary?.path || null,
      paths: matches.map(box => box.path),
      count: matches.reduce((n, box) => n + (box.indexed || 0), 0),
      unread: matches.reduce((n, box) => n + (box.unread || 0), 0),
    }
  })
}
