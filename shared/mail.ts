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
export type MailActionChange = {
  id: number
  before: { folder: string; flags: string[] }
  after: { folder: string; flags: string[] }
}
export type MailActionResult = {
  id: string
  state: string
  changes: MailActionChange[]
  failures: { id: number; error: string }[]
  error: string | null
  undoneBy: string | null
}
