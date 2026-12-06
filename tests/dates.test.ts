import { describe, expect, it } from 'vitest'
import { formatDateTime, formatFullDateTime } from '../app/utils/dates'

describe('Deterministic server/browser dates', () => {
  it('uses stable month names and punctuation', () => {
    expect(formatFullDateTime('2026-09-03T12:16:00Z')).toBe('3 Sep 2026, 14:16')
    expect(formatDateTime('2026-10-30T12:16:00Z')).toBe('30 Oct, 13:16')
  })
  it('applies Copenhagen daylight saving time', () => {
    expect(formatDateTime('2026-07-14T12:16:00Z')).toBe('14 Jul, 14:16')
  })
  it('preserves floating calendar times', () => {
    expect(formatDateTime('2026-10-30T12:16:00')).toBe('30 Oct, 12:16')
  })
})
