// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import CalendarMonthGrid from '../app/components/CalendarMonthGrid.vue'
import { monthGrid, type CalendarEvent } from '../app/utils/calendar'

const span: CalendarEvent = {
  id: 'conference',
  objectId: 1,
  calendar: 'Work',
  calendarId: 2,
  summary: 'Conference',
  description: '',
  location: '',
  start: '2026-12-07',
  end: '2026-12-09',
  allDay: true,
  floating: false,
  timezone: '',
}
const day = '2026-12-07'
const call: CalendarEvent = {
  ...span,
  id: 'call',
  objectId: 2,
  summary: 'Call',
  allDay: false,
  start: `${day}T08:30:00Z`,
  end: `${day}T09:30:00Z`,
}

it('lays out month bars and chips without losing day or event targets', async () => {
  const wrapper = mount(CalendarMonthGrid, {
    props: {
      grid: monthGrid('2026-12'),
      month: '2026-12',
      today: '2026-12-06',
      selectedDay: day,
      events: [span, call],
      byDay: new Map([
        [
          day,
          [
            { event: span, clock: '', continues: false },
            { event: call, clock: '09:30', continues: false },
          ],
        ],
        ['2026-12-08', [{ event: span, clock: '', continues: true }]],
      ]),
      hue: () => ({ '--cal-h': 210 }),
      writable: event => event.id === call.id,
    },
  })
  expect(wrapper.findAll('[data-day]')).toHaveLength(42)
  const cell = wrapper.get(`[data-day="${day}"]`)
  expect(cell.classes()).toContain('selected')
  expect(cell.findAll('.cal-chip')).toHaveLength(1)
  const bar = wrapper.get<HTMLButtonElement>('.cal-bar[data-event-id="conference"]')
  expect(bar.element.style.gridColumn).toBe('1 / span 2')
  expect(bar.attributes('draggable')).toBe('false')
  const chip = cell.get<HTMLButtonElement>('[data-event-id="call"]')
  expect(chip.attributes('draggable')).toBe('true')
  await chip.trigger('click')
  expect(wrapper.emitted('peek')?.[0]?.[0]).toEqual(call)
  await cell.get('.cal-day-number').trigger('dblclick')
  expect(wrapper.emitted('create')).toEqual([[day]])
  wrapper.unmount()
})
