import { describe, expect, it } from 'vitest'
import { actionLabel, collapse, money, shortTime } from '../app/utils/activity'

describe('activity feed helpers', () => {
  it('folds only consecutive entries with the same key', () => {
    const groups = collapse(['a', 'a', 'b', 'a'], value => value)
    expect(groups.map(group => [group.key, group.items.length])).toEqual([
      ['a', 2],
      ['b', 1],
      ['a', 1],
    ])
  })

  it('names actions, including the move destination', () => {
    expect(actionLabel('read')).toBe('Marked read')
    expect(actionLabel('move', 'Receipts')).toBe('Moved to Receipts')
    expect(actionLabel('something-new')).toBe('something-new')
  })

  it('shows only the time for today and adds the day otherwise', () => {
    const now = new Date(2026, 9, 31, 15, 0)
    expect(shortTime(new Date(2026, 9, 31, 9, 5).getTime(), now)).toBe('09:05')
    expect(shortTime(new Date(2026, 9, 30, 9, 5).toISOString(), now)).toBe('30 Oct 09:05')
  })

  it('formats tiny and large costs readably', () => {
    expect(money(0)).toBe('$0')
    expect(money(0.00046)).toBe('$0.0005')
    expect(money(1.234)).toBe('$1.23')
    expect(money(42.6)).toBe('$43')
  })
})
