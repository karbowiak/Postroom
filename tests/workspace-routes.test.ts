import { describe, expect, it } from 'vitest'
import {
  parseWorkspacePath,
  mailFolderPath,
  mailMessagePath,
  workspacePath,
  mailQueuePath,
  mailCollectionPath,
  mailBundlePath,
} from '../app/utils/workspace-routes'
import { folderTree } from '../app/utils/folders'
describe('Workspace locations and folder hierarchy', () => {
  it('uses stable routes for standard collections, drafts and Outbox previews', () => {
    const id = '11111111-1111-4111-a111-111111111111'
    expect(parseWorkspacePath(mailCollectionPath('sent'))?.mail?.collection).toBe('sent')
    expect(parseWorkspacePath(mailCollectionPath('trash'))?.mail?.collection).toBe('trash')
    expect(mailQueuePath('drafts', 'draft:' + id)).toBe('/mail/drafts/' + id)
    expect(parseWorkspacePath(mailQueuePath('drafts', 'draft:' + id))?.mail).toEqual({
      kind: 'queue',
      queue: 'drafts',
      queueItem: 'draft:' + id,
    })
    expect(parseWorkspacePath(mailQueuePath('outbox', 'mail:42'))?.mail).toEqual({
      kind: 'queue',
      queue: 'outbox',
      queueItem: 'mail:42',
    })
    expect(parseWorkspacePath('/mail/drafts/not-an-id')).toBeNull()
    expect(parseWorkspacePath('/mail/folder/Sent')?.mail?.folder).toBe('Sent')
  })
  it('uses unambiguous message and collection paths', () => {
    for (const path of [
      '/mail/9007199254740993',
      '/mail/bundle/9007199254740993/inbox',
      '/mail/outbox/mail/9007199254740993',
      '/mail/constructor',
      '/mail/__proto__',
    ]) {
      expect(parseWorkspacePath(path)).toBeNull()
    }
    expect(parseWorkspacePath('/mail/42')).toEqual({ view: 'mail', mail: { kind: 'message', id: 42 } })
    expect(parseWorkspacePath('/mail/folder/42')).toEqual({
      view: 'mail',
      mail: { kind: 'folder', folder: '42' },
    })
    expect(parseWorkspacePath('/mail/bundle/4')).toEqual({
      view: 'mail',
      mail: { kind: 'folder', folder: 'INBOX', tagId: 4 },
    })
    expect(mailMessagePath(42)).toBe('/mail/42')
    expect(workspacePath('mcp')).toBe('/connect')
    expect(parseWorkspacePath('/connect')).toEqual({ view: 'mcp' })
  })
  it('keeps bundle filters inside an explicit mailbox scope without ambiguous folder names', () => {
    for (const path of [
      '/mail/inbox',
      '/mail/deleted',
      '/mail/all',
      '/mail/folder/Archive/bundle/3',
      '/mail/folder/Français%20%26%20dansk',
      '/mail/42',
      '/mail/drafts',
    ]) {
      const filtered = mailBundlePath(4, path)
      expect(parseWorkspacePath(filtered)?.mail).toEqual({ ...parseWorkspacePath(path)?.mail, tagId: 4 })
      expect(mailBundlePath(undefined, filtered)).toBe(path)
      expect(mailBundlePath(7, filtered)).toBe(mailBundlePath(7, path))
    }
    expect(mailBundlePath(3, '/mail/deleted?q=hello&mode=hybrid')).toBe(
      '/mail/bundle/3/deleted?q=hello&mode=hybrid',
    )
    expect(parseWorkspacePath('/mail/bundle/1/bundle/2/inbox')).toBeNull()
    expect(parseWorkspacePath('/mail/bundle/0/inbox')).toBeNull()
    expect(parseWorkspacePath('/mail/bundle/3/unknown')).toBeNull()
  })
  it('round-trips nested folders, spaces, Unicode and reserved characters', () => {
    for (const folder of ['Archive/2024', 'Archive/Français & dansk', 'Archive/50% #1', 'Inbox.other']) {
      expect(parseWorkspacePath(mailFolderPath(folder))?.mail?.folder).toBe(folder)
    }
    expect(parseWorkspacePath('/calendar/14%3A2026-11-01T10%3A00%3A00Z')?.entityId).toBe(
      '14:2026-11-01T10:00:00Z',
    )
    expect(parseWorkspacePath('/does-not-exist')).toBeNull()
  })
  it('gives each settings page its own address', () => {
    expect(parseWorkspacePath('/settings/accounts')).toEqual({ view: 'settings', entityId: 'accounts' })
    expect(parseWorkspacePath('/settings')).toEqual({ view: 'settings' })
    expect(parseWorkspacePath('/settings/Accounts')).toBeNull()
    expect(parseWorkspacePath('/settings/accounts/extra')).toBeNull()
  })
  it('scopes folders, special mailboxes and All mail to one mail account, inside bundles too', () => {
    expect(mailFolderPath('INBOX', 2)).toBe('/mail/account/2/inbox')
    expect(mailFolderPath('Work/Projects', 2)).toBe('/mail/account/2/folder/Work/Projects')
    expect(mailFolderPath('', 2)).toBe('/mail/account/2/all')
    expect(mailFolderPath('')).toBe('/mail/all')
    expect(parseWorkspacePath('/mail/account/2/all')?.mail).toEqual({ kind: 'all', mailAccountId: 2 })
    expect(mailCollectionPath('trash', 3)).toBe('/mail/account/3/deleted')
    expect(parseWorkspacePath('/mail/account/2/folder/Work/Projects')?.mail).toEqual({
      kind: 'folder',
      folder: 'Work/Projects',
      mailAccountId: 2,
    })
    expect(parseWorkspacePath(mailBundlePath(4, '/mail/account/3/archive'))?.mail).toEqual({
      kind: 'collection',
      collection: 'archive',
      mailAccountId: 3,
      tagId: 4,
    })
    expect(parseWorkspacePath('/mail/account/2')).toBeNull()
    expect(parseWorkspacePath('/mail/account/2/drafts')).toBeNull()
    expect(parseWorkspacePath('/mail/account/0/inbox')).toBeNull()
  })
  it('includes real and nonselectable parent folders with arbitrary delimiters', () => {
    const tree = folderTree([
      { path: 'Archive/2025/Receipts', name: 'Receipts', indexed: 9, delimiter: '/' },
      { path: 'Archive', name: 'Archive', indexed: 2, delimiter: '/' },
      { path: 'Work.Projects', name: 'Projects', indexed: 5, delimiter: '.' },
    ])
    const archive = tree.find(node => node.path === 'Archive')!
    expect(archive.children[0]?.path).toBe('Archive/2025')
    expect(archive.children[0]?.synthetic).toBe(true)
    expect(archive.children[0]?.children[0]?.indexed).toBe(9)
    expect(tree.find(node => node.path === 'Work')?.children[0]?.path).toBe('Work.Projects')
  })
})
