import { details, element, formatDate, list, record, string } from './elements'

export function render(message: Record<string, unknown>) {
  if (typeof message.id !== 'number') return [element('p', 'status', 'No message available.')]
  const attachments = list(message.attachments)
    .map(item => string(record(item).filename))
    .filter(Boolean)
  return [
    element(
      'article',
      'message',
      element('h2', '', string(message.subject) || '(No subject)'),
      ...details('From', [string(message.sender)].filter(Boolean)),
      ...details('To', [string(message.recipients)].filter(Boolean)),
      element('p', 'meta', formatDate(message.date)),
      ...details('Attachments', attachments),
      element('p', 'message-body', string(message.text) || 'No plain text available.'),
      ...(typeof message.nextOffset === 'number'
        ? [element('p', 'status', 'More text is available through the assistant.')]
        : []),
    ),
  ]
}
