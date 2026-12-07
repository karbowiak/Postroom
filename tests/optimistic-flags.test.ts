import { describe, expect, it } from 'vitest'
import { applyFlagChange, flagChange } from '../app/utils/optimistic-flags'

describe('optimistic flag changes', () => {
  it('marks list rows and card rows at once and restores them on failure', () => {
    const rows = [
      { id: 1, flags: ['\\Seen'] },
      { id: '2', flags: ['\\Seen', '\\Flagged'] },
      { id: 3, flags: ['\\Seen'] },
    ]
    const cards = [
      { id: 1, unread: false, starred: false },
      { id: 3, unread: false, starred: true },
    ]
    const undo = applyFlagChange(flagChange('unread')!, [1, 2], rows, cards)
    expect(rows.map(row => row.flags)).toEqual([[], ['\\Flagged'], ['\\Seen']])
    expect(cards.map(card => card.unread)).toEqual([true, false])

    undo()
    expect(rows.map(row => row.flags)).toEqual([['\\Seen'], ['\\Seen', '\\Flagged'], ['\\Seen']])
    expect(cards.map(card => card.unread)).toEqual([false, false])
  })

  it('stars cards and leaves moves to the server', () => {
    const cards = [{ id: 4, unread: true, starred: false }]
    applyFlagChange(flagChange('flag')!, [4], [], cards)
    expect(cards[0]!.starred).toBe(true)
    expect(flagChange('archive')).toBeUndefined()
    expect(flagChange('move')).toBeUndefined()
  })
})
