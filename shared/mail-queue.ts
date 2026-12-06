import type { MailAttachment } from './mail'
export type MailQueue = 'drafts' | 'outbox'
export interface MailQueueItem {
  id: string
  kind: 'draft' | 'message'
  draftId: string | null
  mailId: number | null
  mailAccountId?: number | null
  state: string
  subject: string
  sender: string
  recipients: string
  date: string
  snippet: string
  error: string | null
  warning: string | null
  flags: string[]
  tags: never[]
  serverKeywords: string[]
  attachments: MailAttachment[]
}
export interface MailQueuePage {
  messages: MailQueueItem[]
  total: number
  nextOffset: number | null
}
export function mailQueueState(state: string) {
  return (
    (
      {
        draft: 'Draft',
        queued: 'Waiting to send',
        sending: 'Sending…',
        uncertain: 'Check delivery',
        'sent-unfiled': 'Sent · filing pending',
        sent: 'Sent',
        server: 'On mail server',
      } as Record<string, string>
    )[state] || state
  )
}
