// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { consentGroups, redirectHost } from '../app/utils/oauth-consent'

it('groups requested permissions by area with reading first, and marks changes and sending', () => {
  const groups = consentGroups(['mail.send', 'contacts.read', 'mail.read', 'mail.write'])
  expect(groups.map(group => group.area)).toEqual(['Mail', 'Contacts'])
  expect(groups[0]!.scopes.map(scope => [scope.id, scope.kind])).toEqual([
    ['mail.read', 'read'],
    ['mail.write', 'change'],
    ['mail.send', 'send'],
  ])
  expect(groups[0]!.scopes[2]!.note).toBe('The client can send mail as you.')
  expect(consentGroups(['calendar.write']).map(group => group.area)).toEqual(['Calendar'])
})

it('lists a permission it does not know under Other, as a change', () => {
  expect(consentGroups(['mail.read', 'files.read']).at(-1)).toMatchObject({
    area: 'Other',
    scopes: [{ id: 'files.read', kind: 'change' }],
  })
})

it('shows the return address as its host', () => {
  expect(redirectHost('https://chatgpt.com/connector_platform_oauth_redirect')).toBe('chatgpt.com')
  expect(redirectHost('http://127.0.0.1:45012/callback')).toBe('127.0.0.1:45012')
  expect(redirectHost('not a url')).toBe('not a url')
})
