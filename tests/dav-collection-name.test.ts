import { describe, expect, it } from 'vitest'
import { collectionName } from '../server/lib/dav'

describe('collectionName', () => {
  it('replaces the Nextcloud task list placeholder and falls back to the kind', () => {
    expect(collectionName('DEFAULT_TASK_CALENDAR_NAME', 'calendar')).toBe('Tasks')
    expect(collectionName('Personal', 'calendar')).toBe('Personal')
    expect(collectionName('  ', 'calendar')).toBe('calendar')
    expect(collectionName(undefined, 'addressbook')).toBe('addressbook')
  })
})
