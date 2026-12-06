import { mailSender } from '../app/utils/mail-presentation'
import { element, formatDate, list, resultList, string, strings } from './elements'

function messageRow(message: Record<string, unknown>) {
  const flags = strings(message.flags)
  const unread = !flags.includes('\\Seen')
  const attachments = list(message.attachments).length
  const metadata = [
    unread ? 'Unread' : '',
    flags.includes('\\Flagged') ? 'Flagged' : '',
    attachments ? `${attachments} ${attachments === 1 ? 'attachment' : 'attachments'}` : '',
  ].filter(Boolean)
  return element(
    'li',
    unread ? 'row unread' : 'row',
    element(
      'div',
      'row-header',
      element('span', 'sender', mailSender(string(message.sender)).name),
      element('span', 'date', formatDate(message.date)),
    ),
    element('p', 'subject', string(message.subject) || '(No subject)'),
    element('p', 'snippet', string(message.snippet)),
    ...(metadata.length ? [element('p', 'meta', metadata.join(' · '))] : []),
  )
}

export const render = (data: Record<string, unknown>) =>
  resultList(data, 'messages', 'No matching messages.', messageRow)
