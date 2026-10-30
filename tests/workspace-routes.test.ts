import { describe, expect, it } from 'vitest'
import {
  parseWorkspacePath,
  mailFolderPath,
  mailMessagePath,
  workspacePath,
} from '../app/utils/workspace-routes'
import { folderTree } from '../app/utils/folders'
describe('Workspace locations and folder hierarchy', () => {
  it('uses unambiguous message and collection paths', () => {
    expect(parseWorkspacePath('/mail/42')).toEqual({ view: 'mail', mail: { kind: 'message', id: 42 } })
    expect(parseWorkspacePath('/mail/folder/42')).toEqual({
      view: 'mail',
      mail: { kind: 'folder', folder: '42' },
    })
    expect(parseWorkspacePath('/mail/bundle/4')).toEqual({ view: 'mail', mail: { kind: 'bundle', tagId: 4 } })
    expect(mailMessagePath(42)).toBe('/mail/42')
    expect(workspacePath('mcp')).toBe('/connect')
    expect(parseWorkspacePath('/connect')).toEqual({ view: 'mcp' })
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
