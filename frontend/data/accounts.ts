// Helpers for walking the unified GET /api/accounts tree (mail, CalDAV, CardDAV, Nextcloud, groups).
import type { Schemas } from '../api/client'

export type AccountView = Schemas['AccountView']
export type AccountKind = Schemas['Kind2']

/** Flattens an account tree depth-first into a list of all accounts and managed children. */
export function flattenAccounts(tree: readonly AccountView[]): AccountView[] {
  const out: AccountView[] = []
  const visit = (node: AccountView) => {
    out.push(node)
    for (const child of node.children) visit(child)
  }
  for (const node of tree) visit(node)
  return out
}

/** Every mail account in the account tree (standalone or inside a provider group). */
export function mailAccounts(tree: readonly AccountView[]): AccountView[] {
  return flattenAccounts(tree).filter(account => account.type === 'mail')
}

/** Every CalDAV/CardDAV account in the tree (standalone, under Nextcloud, or under a group). */
export function davAccounts(tree: readonly AccountView[]): AccountView[] {
  return flattenAccounts(tree).filter(account => account.type === 'caldav' || account.type === 'carddav')
}

/** Every Nextcloud parent account in the tree. */
export function nextcloudAccounts(tree: readonly AccountView[]): AccountView[] {
  return flattenAccounts(tree).filter(account => account.type === 'nextcloud')
}

/** Primary IMAP host for a mail account view. */
export function accountHost(account: AccountView): string {
  return account.imap?.host ?? ''
}

/** Primary IMAP username for a mail account view. */
export function accountUser(account: AccountView): string {
  return account.imap?.username ?? ''
}
