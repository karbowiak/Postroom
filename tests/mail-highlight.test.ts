import { describe, expect, it } from 'vitest'
import {
  dueNote,
  formatMoney,
  highlightEventFields,
  highlightMoment,
  highlightView,
  highlightWhen,
  statusLabel,
} from '../app/utils/mail-highlight'

// Monday 7 December 2026, 10:00 in Copenhagen.
const now = Date.parse('2026-12-07T09:00:00Z')
const evidence = {
  source: 'markup' as const,
  confidence: 'confirmed-source' as const,
  evidence: [] as string[],
}

describe('inbox highlights', () => {
  it('reads dates, wall times and foreign zones on the display clock', () => {
    expect(highlightMoment({ iso: '2026-12-09' })).toEqual({ day: '2026-12-09', clock: '' })
    expect(highlightMoment({ iso: '2026-12-12T18:30:00' })).toEqual({ day: '2026-12-12', clock: '18:30' })
    expect(highlightMoment({ iso: '2026-12-12T18:30:00', zone: 'Europe/London' })).toEqual({
      day: '2026-12-12',
      clock: '19:30',
    })
    expect(highlightMoment({ iso: '2026-12-12T23:30:00Z' })).toEqual({ day: '2026-12-13', clock: '00:30' })
    expect(highlightMoment({ iso: '2026-12-12T18:30', zone: 'Not/AZone' })?.clock).toBe('18:30')
  })

  it('formats ranges, exclusive all-day ends and due dates', () => {
    const at = (iso: string) => ({ iso, zone: 'Europe/Copenhagen' })
    expect(highlightWhen(at('2026-12-12T18:30'), at('2026-12-12T21:00'), now)).toBe(
      'Sat 12 Dec · 18:30–21:00',
    )
    expect(highlightWhen(at('2026-12-08T09:00'), undefined, now)).toBe('Tomorrow · 09:00')
    expect(highlightWhen({ iso: '2026-12-11' }, { iso: '2026-12-13' }, now)).toBe('Fri 11 Dec – Sat 12 Dec')
    expect(highlightWhen({ iso: '2026-12-11' }, { iso: '2026-12-12' }, now)).toBe('Fri 11 Dec')
    expect(highlightWhen({ iso: '2027-01-04' }, undefined, now)).toBe('Mon 4 Jan 2027')
    expect(dueNote({ iso: '2026-12-10' }, now)).toEqual({ text: 'in 3 days', warn: false })
    expect(dueNote({ iso: '2026-12-07' }, now)).toEqual({ text: 'today', warn: true })
    expect(dueNote({ iso: '2026-12-05' }, now)).toEqual({ text: 'overdue by 2 days', warn: true })
  })

  it('formats money and sender statuses', () => {
    expect(formatMoney({ amount: '12', currency: 'XYZW' })).toBe('12 XYZW')
    expect(statusLabel('http://schema.org/OrderInTransit')).toBe('In transit')
    expect(statusLabel('OutForDelivery')).toBe('Out for delivery')
  })

  it('chooses the facts for each kind', () => {
    expect(
      highlightView(
        {
          ...evidence,
          kind: 'order',
          merchant: 'Kiln & Quill',
          item: 'Sage mug',
          otherItems: 2,
          status: 'OrderCancelled',
          total: { amount: '30', currency: 'EUR' },
        },
        now,
      ),
    ).toMatchObject({
      title: 'Kiln & Quill',
      detail: 'Sage mug +2 more · €30.00',
      note: 'Cancelled',
      warn: true,
    })
    expect(
      highlightView(
        { ...evidence, kind: 'bill', issuer: 'Harbour Power', status: 'due', dueAt: { iso: '2026-12-10' } },
        now,
      ),
    ).toMatchObject({ detail: 'Due Thu 10 Dec', note: 'in 3 days' })
    expect(
      highlightView(
        {
          ...evidence,
          kind: 'travel',
          travelType: 'flight',
          legs: [
            {
              origin: 'CPH',
              destination: 'LHR',
              operator: 'SK',
              serviceNumber: '501',
              departure: { iso: '2026-12-12T07:15', zone: 'Europe/Copenhagen' },
            },
            {
              origin: 'LHR',
              destination: 'EDI',
              departure: { iso: '2026-12-12T11:00', zone: 'Europe/London' },
            },
          ],
        },
        now,
      ),
    ).toMatchObject({ title: 'CPH → LHR', detail: 'Sat 12 Dec · 07:15 · SK 501', note: '+1 leg' })
  })

  it('fills the event editor with an hour for a start without an end', () => {
    expect(
      highlightEventFields({
        ...evidence,
        kind: 'event',
        title: 'Lantern Walk',
        start: { iso: '2026-12-12T18:30', zone: 'Europe/Copenhagen' },
        location: 'Bramble Quay',
      }),
    ).toEqual({
      summary: 'Lantern Walk',
      location: 'Bramble Quay',
      description: '',
      allDay: false,
      start: '2026-12-12T17:30:00.000Z',
      end: '2026-12-12T18:30:00.000Z',
    })
  })
})
