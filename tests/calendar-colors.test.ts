import { describe, expect, it } from 'vitest'
import { assignCalendarHues, hexHue } from '../app/utils/calendar-colors'
import { collectionSections } from '../app/utils/collections'

const distance = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b))

describe('calendar colours', () => {
  it('reads hues from server colours and ignores greys', () => {
    expect(hexHue('#ff0000')).toBe(0)
    expect(hexHue('#0082c9')).toBe(201)
    expect(hexHue('#00ff00ff')).toBe(120)
    expect(hexHue('#777777')).toBeNull()
    expect(hexHue(null)).toBeNull()
  })
  it('keeps distinct server colours and moves clashing ones apart', () => {
    const hues = assignCalendarHues([
      { id: 1, name: 'Personal', color: '#0082c9' },
      { id: 2, name: 'Personal', color: '#0082c9' },
      { id: 3, name: 'Work', color: '#e00000' },
    ])
    expect(hues.get(1)).toBe(201)
    expect(hues.get(3)).toBe(0)
    expect(distance(hues.get(2)!, 201)).toBeGreaterThanOrEqual(30)
  })
  it('spreads many calendars without repeating a colour', () => {
    const calendars = Array.from({ length: 12 }, (_, id) => ({ id, name: `Calendar ${id}` }))
    const hues = [...assignCalendarHues(calendars).values()]
    for (const [i, a] of hues.entries()) {
      for (const b of hues.slice(i + 1)) expect(distance(a, b)).toBeGreaterThanOrEqual(12)
    }
  })
  it('lists one account without a heading and several in labelled sections', () => {
    const one = collectionSections([
      { id: 1, name: 'Personal', accountId: 1, accountLabel: 'Nextcloud' },
      { id: 2, name: 'Work', accountId: 1, accountLabel: 'Nextcloud' },
    ])
    expect(one).toEqual([{ label: '', items: expect.any(Array) }])
    const two = collectionSections([
      { id: 1, name: 'Personal', accountId: 1, accountLabel: 'Nextcloud' },
      { id: 3, name: 'Personal', accountId: 2, accountLabel: 'iCloud' },
    ])
    expect(two.map(section => [section.label, section.items.map(item => item.id)])).toEqual([
      ['Nextcloud', [1]],
      ['iCloud', [3]],
    ])
  })
})
