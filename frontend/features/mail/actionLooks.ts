// Shared icon and tone table for mail actions across Toolbar, BulkBar, ContextMenu, and SwipeRow.
import { icon } from '../../ui/icons'

export const mailActionLooks = {
  open: { label: 'Open', icon: icon.mailOpen, tone: 'primary' },
  reply: { label: 'Reply', icon: icon.reply, tone: 'primary' },
  replyAll: { label: 'Reply all', icon: icon.replyAll, tone: 'primary' },
  forward: { label: 'Forward', icon: icon.forward, tone: 'primary' },
  archive: { label: 'Archive', icon: icon.archive, tone: 'c-blue' },
  trash: { label: 'Delete', icon: icon.trash, tone: 'c-red' },
  junk: { label: 'Junk', icon: icon.junk, tone: 'c-orange' },
  notJunk: { label: 'Not junk', icon: icon.notJunk, tone: 'c-orange' },
  move: { label: 'Move', icon: icon.move, tone: 'c-cyan' },
  read: { label: 'Read', icon: icon.mailOpen, tone: 'c-green' },
  // A closed envelope, as mail apps draw Mark as unread; an envelope with a plus reads as new mail.
  unread: { label: 'Unread', icon: icon.mail, tone: 'c-green' },
  tag: { label: 'Tags', icon: icon.tag, tone: 'c-pink' },
  flag: { label: 'Flag', icon: icon.flag, tone: 'c-yellow' },
  unflag: { label: 'Remove flag', icon: icon.unflag, tone: 'c-yellow' },
  suggest: { label: 'Suggest tags with AI', icon: icon.sparkles, tone: 'c-purple' },
  source: { label: 'View source', icon: icon.codeXml, tone: 'muted-foreground' },
  select: { label: 'Select', icon: icon.squareCheck, tone: 'muted-foreground' },
} as const
