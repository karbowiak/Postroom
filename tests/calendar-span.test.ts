import { describe, expect, it } from 'vitest'
import { spanDays, spanStep, swipePage } from '../app/utils/calendar'

describe('Calendar time-grid spans', () => {
  it('shows one day, three days from the selected day, or Monday to Sunday', () => {
    expect(spanDays('day', '2026-12-31')).toEqual(['2026-12-31'])
    expect(spanDays('days', '2026-12-31')).toEqual(['2026-12-31', '2027-01-01', '2027-01-02'])
    expect(spanDays('week', '2026-12-06')).toEqual([
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
    ])
    expect(spanStep).toEqual({ day: 1, days: 3, week: 7 })
  })

  it('pages on a clear sideways swipe only', () => {
    expect(swipePage(-80, 10)).toBe(1)
    expect(swipePage(90, -20)).toBe(-1)
    expect(swipePage(40, 0)).toBe(0)
    expect(swipePage(-80, 50)).toBe(0)
  })
})
