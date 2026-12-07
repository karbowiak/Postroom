import type { SenderNotice } from '../../shared/mail-reporter'

export const senderNoticeText: Record<SenderNotice, string> = {
  'insufficient-mail': 'There is too little recent incoming mail to identify your receiving server.',
  'insufficient-domains':
    'Recent incoming mail comes from too few different domains to identify your receiving server.',
  'insufficient-reports': 'Too few recent messages include a report to identify your receiving server.',
  conflicting:
    'Recent messages name different receiving servers. Check the server ID in your mail account settings.',
  'confirmation-required':
    'Recent mail names a different receiving server. Confirm its ID in your mail account settings.',
  'pin-expired': 'Your confirmed server ID has expired. Confirm it again in your mail account settings.',
  unavailable: 'Receiving server identification is unavailable.',
  'missing-report': 'This message has no authentication report.',
  'different-reporter': 'This message has no matching report from your receiving server.',
  'domain-failed': 'Your receiving server did not authenticate the From domain for this message.',
  'unknown-delivery': 'Postroom could not trace this message to a recent delivery through your Inbox.',
}
