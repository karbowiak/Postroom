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
type MailPlace = { folder: string; flags: string[]; mailAccountId?: number }
/** A server message, pinned down so it can be found again for Undo. */
export type MailCopy = { mailAccountId: number; folder: string; uid: number; uidValidity: string }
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
export type MailActionResult = {
  id: string
  state: string
  changes: MailActionChange[]
  failures: { id: number; error: string }[]
  error: string | null
  undoneBy: string | null
}
