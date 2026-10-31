// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import CalendarTimeGrid from '../app/components/CalendarTimeGrid.vue'
import { allDayBars, eventSegments, packSegments, clockLabel } from '../app/utils/calendar-layout'
import type { CalendarEvent } from '../app/utils/calendar'

function ev(id: string, start: string, end: string, extra: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id,
    objectId: 1,
    calendar: 'Work',
    summary: `Event ${id}`,
    description: '',
    location: '',
    start,
    end,
    allDay: false,
    floating: true,
    timezone: '',
    ...extra,
  }
}
const week = [
  '2026-10-26',
  '2026-10-27',
  '2026-10-28',
  '2026-10-29',
  '2026-10-30',
  '2026-10-31',
  '2026-11-01',
]

describe('calendar layout', () => {
  it('splits events crossing midnight per day', () => {
    const segments = eventSegments(ev('a', '2026-10-27T22:00:00', '2026-10-28T01:30:00'), week)
    expect(segments.map(s => [s.day, s.start, s.end])).toEqual([
      ['2026-10-27', 1320, 1440],
      ['2026-10-28', 0, 90],
    ])
  })
  it('packs overlapping segments side by side', () => {
    const base = { day: '2026-10-27' }
    const a = { ...base, event: ev('a', '', ''), start: 540, end: 600 }
    const b = { ...base, event: ev('b', '', ''), start: 570, end: 630 }
    const c = { ...base, event: ev('c', '', ''), start: 600, end: 660 }
    const d = { ...base, event: ev('d', '', ''), start: 900, end: 960 }
    const placed = packSegments([a, b, c, d])
    expect(placed.map(p => [p.event.id, p.col, p.cols])).toEqual([
      ['a', 0, 2],
      ['b', 1, 2],
      ['c', 0, 2],
      ['d', 0, 1],
    ])
  })
  it('clips and lanes all-day bars', () => {
    const bars = allDayBars(
      [
        ev('a', '2026-10-24', '2026-10-28', { allDay: true }),
        ev('b', '2026-10-27', '2026-10-28', { allDay: true }),
      ],
      week,
    )
    expect(bars[0]).toMatchObject({ from: 0, span: 2, lane: 0, clipStart: true, clipEnd: false })
    expect(bars[1]).toMatchObject({ from: 1, span: 1, lane: 1 })
    expect(clockLabel(1440)).toBe('24:00')
  })
})

describe('CalendarTimeGrid', () => {
  let wrapper: VueWrapper
  afterEach(() => wrapper?.unmount())
  const events = [
    ev('t1', '2026-10-27T09:00:00', '2026-10-27T10:00:00', { location: 'Room 1' }),
    ev('d1', '2026-10-27', '2026-10-28', { allDay: true }),
  ]
  const mountGrid = () =>
    (wrapper = mount(CalendarTimeGrid, {
      props: { days: week, events, today: '2026-10-27', activeId: 't1' },
    }))

  it('renders columns, blocks and the all-day bar', () => {
    mountGrid()
    expect(wrapper.findAll('.tg-heading')).toHaveLength(7)
    expect(wrapper.find('.tg-heading.today').text()).toContain('27')
    const block = wrapper.find('.tg-event')
    expect(block.attributes('aria-label')).toBe('Event t1, 09:00 - 10:00')
    expect(block.classes()).toContain('active')
    expect(block.attributes('style')).toContain('top: 432px')
    expect(wrapper.find('.tg-bar').attributes('data-event-id')).toBe('d1')
    expect(wrapper.find('.tg-now').exists()).toBe(true)
  })
  it('emits peek, open, context and create', async () => {
    mountGrid()
    await wrapper.find('.tg-event').trigger('click')
    await wrapper.find('.tg-event').trigger('dblclick')
    await wrapper.find('.tg-event').trigger('contextmenu')
    await wrapper.find('.tg-bar').trigger('click')
    expect(wrapper.emitted('peek')).toHaveLength(2)
    expect(wrapper.emitted('open')).toHaveLength(1)
    expect(wrapper.emitted('context')![0]).toEqual([{ event: events[0] }])
    await wrapper.find('.tg-allday-cell').trigger('dblclick')
    expect(wrapper.emitted('create')![0]).toEqual(['2026-10-26'])
    await wrapper.find('.tg-col').trigger('dblclick', { clientY: 100 })
    expect(wrapper.emitted('create')![1]).toEqual(['2026-10-26', '02:00'])
  })
})
