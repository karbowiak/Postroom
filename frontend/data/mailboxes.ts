// The mailbox sidebar's model: a unified section, then one section per account, as in the
// reference MailFolderNav. Roles come from the folder's `role`; other folders follow in path order.
import type { FolderSummary, MailAccount, UserStatus } from '../api/types'
import { mailRoleLabels } from './mail'
import type { MailCollection } from './mail'
import type { MailRoute } from './routes'

export type MailboxIconName = 'inbox' | 'all' | 'drafts' | 'outbox' | 'files' | MailCollection | 'folder'

export interface MailboxItem {
  key: string
  label: string
  route: MailRoute
  icon: MailboxIconName
  count?: number
  folderId?: number
}

export interface MailboxSection {
  key: string
  label: string | null
  items: MailboxItem[]
}

const collections: MailCollection[] = ['sent', 'junk', 'trash', 'archive']
const roleOf = (box: FolderSummary) => collections.find(role => box.role === role)

export const isInboxFolder = (box: Pick<FolderSummary, 'path'>) => box.path.toUpperCase() === 'INBOX'
export const isInboxRoute = (route: MailRoute) => route.kind === 'folder' && (route.folder ?? 'INBOX').toUpperCase() === 'INBOX'

/** The path of an account's Inbox: the folder with the `inbox` role or the IMAP name, else `INBOX`. */
export const inboxPath = (folders: readonly FolderSummary[], accountId: number) =>
  folders.find(box => box.accountId === accountId && (box.role === 'inbox' || isInboxFolder(box)))?.path ?? 'INBOX'

/**
 * The sections, as the reference's MailSidebar draws them: the unified mailboxes, then one section
 * per account when there are several, or one "Folders" section when there is one. Counts follow the
 * reference: totals for Drafts, Outbox, Sent and Archive, unread for the others; All mail shows its total.
 * Drafts and Outbox come from the status's `mail.queues`, the totals of their unfiltered lists.
 */
export function mailboxSections(folders: FolderSummary[], accounts: MailAccount[], status?: UserStatus): MailboxSection[] {
  const queues = status?.mail.queues
  const boxes = folders.filter(box => box.selectable)
  const counts = status?.mail.mailboxes ?? []
  const sum = (match: (box: (typeof counts)[number]) => boolean, field: 'unread' | 'indexed') =>
    counts.filter(match).reduce((n, box) => n + box[field], 0) || undefined
  const inboxOf = (accountId?: number) => sum(box => box.path.toUpperCase() === 'INBOX' && (accountId === undefined || box.mailAccountId === accountId), 'unread')
  const roleCount = (role: MailCollection, accountId?: number) =>
    sum(box => box.role === role && (accountId === undefined || box.mailAccountId === accountId), role === 'sent' || role === 'archive' ? 'indexed' : 'unread')
  const unified: MailboxSection = {
    key: 'unified', label: null,
    items: [
      { key: 'inbox', label: 'Inbox', route: { kind: 'folder', folder: 'INBOX' }, icon: 'inbox', count: inboxOf() },
      { key: 'all', label: 'All mail', route: { kind: 'all' }, icon: 'all', count: status?.mail.visibleMessages },
      { key: 'drafts', label: 'Drafts', route: { kind: 'queue', queue: 'drafts' }, icon: 'drafts', count: queues?.drafts || undefined },
      { key: 'outbox', label: 'Outbox', route: { kind: 'queue', queue: 'outbox' }, icon: 'outbox', count: queues?.outbox || undefined },
      ...collections.filter(role => boxes.some(box => roleOf(box) === role)).map(role => ({
        key: role, label: mailRoleLabels[role], route: { kind: 'collection', collection: role } as MailRoute, icon: role, count: roleCount(role),
      })),
      { key: 'files', label: 'Files', route: { kind: 'files' }, icon: 'files' },
    ],
  }
  const ordinary = (own: FolderSummary[], accountId: number): MailboxItem[] =>
    // The provider's Drafts folder stays out: Drafts above is Postroom's own, and a second one would repeat it.
    own.filter(box => !isInboxFolder(box) && !roleOf(box) && box.role !== 'drafts').sort((a, b) => a.path.localeCompare(b.path)).map(box => ({
      key: `${accountId}:${box.path}`, label: box.path.split(box.delimiter ?? '/').pop()!,
      route: { kind: 'folder', folder: box.path, mailAccountId: accountId }, icon: 'folder', folderId: box.id,
    }))
  if (accounts.length === 1) {
    const only = accounts[0]!
    return [unified, { key: 'account-' + only.id, label: 'Folders', items: ordinary(boxes.filter(box => box.accountId === only.id), only.id) }]
  }
  const sections = accounts.map(account => {
    const own = boxes.filter(box => box.accountId === account.id)
    const items: MailboxItem[] = []
    if (own.some(isInboxFolder)) {
      items.push({ key: `${account.id}:inbox`, label: 'Inbox', route: { kind: 'folder', folder: 'INBOX', mailAccountId: account.id }, icon: 'inbox', count: inboxOf(account.id) })
    }
    for (const role of collections) {
      if (own.some(box => roleOf(box) === role)) {
        items.push({ key: `${account.id}:${role}`, label: mailRoleLabels[role], route: { kind: 'collection', collection: role, mailAccountId: account.id }, icon: role, count: roleCount(role, account.id) })
      }
    }
    return { key: 'account-' + account.id, label: account.label, items: [...items, ...ordinary(own, account.id)] }
  })
  return [unified, ...sections]
}

/** Two mailbox routes name the same list. */
export function sameMailbox(a: MailRoute, b: MailRoute) {
  return a.kind === b.kind && (a.folder ?? '').toUpperCase() === (b.folder ?? '').toUpperCase()
    && a.collection === b.collection && a.queue === b.queue && a.mailAccountId === b.mailAccountId && (a.keyword ?? '') === (b.keyword ?? '')
}

/** The list title for a mailbox route. */
export function mailboxTitle(route: MailRoute, accounts: MailAccount[] = []) {
  const account = route.mailAccountId ? accounts.find(a => a.id === route.mailAccountId)?.label : undefined
  const name = route.kind === 'all' ? 'All mail'
    : route.kind === 'collection' && route.collection ? mailRoleLabels[route.collection]
      : route.kind === 'folder' ? (isInboxRoute(route) ? 'Inbox' : route.folder!.split('/').pop()!)
        : route.kind === 'files' ? 'Files' : route.kind === 'review' ? 'Review'
          : route.kind === 'keyword' && route.keyword ? route.keyword : 'Mail'
  return account ? `${name} · ${account}` : name
}
