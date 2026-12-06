import { details, element, resultList, string, strings } from './elements'

function contactRow(contact: Record<string, unknown>) {
  return element(
    'li',
    'row',
    element('h2', '', string(contact.name) || '(Unnamed contact)'),
    ...details('Email', strings(contact.emails)),
    ...details('Phone', strings(contact.phones)),
    ...details('Address book', [string(contact.addressBook)].filter(Boolean)),
  )
}

export const render = (data: Record<string, unknown>) =>
  resultList(data, 'contacts', 'No matching contacts.', contactRow)
