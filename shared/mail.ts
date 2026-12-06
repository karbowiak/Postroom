import type { TagColor } from './tag-library'
export type MailPreferences = {
  markReadDelay: number | null
  mirrorLabels: boolean
  folders: { archive: string; trash: string; junk: string; sent: string; drafts: string }
  smtpPort: 465 | 587
  signature: string
  sendDelay: number
}
export const defaultMailPreferences: MailPreferences = {
  markReadDelay: 3,
  mirrorLabels: true,
  folders: { archive: '', trash: '', junk: '', sent: '', drafts: '' },
  smtpPort: 465,
  signature: '',
  sendDelay: 5,
}
export type MailActionKind =
  'read' | 'unread' | 'flag' | 'unflag' | 'archive' | 'trash' | 'junk' | 'not-junk' | 'move'
/** Folders mail can move to, per mail account; one group without an account when there is one. */
export type MailMoveTarget = { label: string; mailAccountId?: number; folders: string[] }
type MailPlace = {
  folder: string
  flags: string[]
  mailAccountId?: number
  mailboxId?: number
  uid?: number
  uidValidity?: string
}
/** A server message, pinned down so it can be found again for Undo. */
export type MailCopy = { mailAccountId: number; folder: string; uid: number; uidValidity: string }
export type MailAnnotation = {
  source: 'manual' | 'ai'
  state: 'accepted' | 'suggested' | 'rejected'
  model: string | null
  score: number | null
  reason: string | null
}
export type MailTag = MailAnnotation & {
  id: number
  name: string
  color: TagColor
  bundle: boolean
  updated_at: number
}
/** `inline` marks an image that the body shows, such as a signature logo. Older mail may not have it yet. */
export type MailAttachment = { filename: string; contentType: string; size: number; inline?: boolean }
/** The attachments that are files of their own; inline images belong to the body. Matches `has_attachments`. */
export function fileAttachments<T extends { inline?: boolean }>(attachments: T[] | undefined) {
  return (attachments || []).filter(file => !file.inline)
}
/** Metadata shared by search, mailbox lists and the message reader. */
export type MailSummary = {
  id: number
  subject: string
  sender: string
  recipients: string
  date: string
  snippet: string
  folder: string
  mailAccountId: number | null
  flags: string[]
  attachments: (MailAttachment & { index: number })[]
  serverKeywords: string[]
  tags: MailTag[]
  rank?: number
  distance?: number
  score?: number
}
export type MailActionChange = {
  id: number
  before: MailPlace
  after: MailPlace
  /**
   * A move into another account copies the message there and keeps the original in its own
   * account's Trash; Undo puts the original back and removes the copy.
   */
  transfer?: { original: MailCopy; copy: MailCopy }
}
export function sameMailFlags(left: readonly string[], right: readonly string[]) {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
}
/** Folder paths are local to a mail account: INBOX → INBOX can still be a move. */
export function mailLocationChanged(change: Pick<MailActionChange, 'before' | 'after'>) {
  return (
    change.before.folder !== change.after.folder || change.before.mailAccountId !== change.after.mailAccountId
  )
}
export type MailActionResult = {
  id: string
  state: string
  changes: MailActionChange[]
  failures: { id: number; error: string; status?: 'skipped' | 'uncertain' }[]
  error: string | null
  undoneBy: string | null
}
export type MailUndoResult = MailActionResult | { results: MailActionResult[] }
/** A replay may return one recorded undo, while a bulk undo returns one result per message. */
export function mailUndoFailed(outcome: MailUndoResult) {
  const results = 'results' in outcome ? outcome.results : [outcome]
  return results.some(result => result.state !== 'done')
}
