// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import CalendarAgenda from '../app/components/CalendarAgenda.vue'

const Button = defineComponent({
  setup(_props, { attrs }) {
    return () => h('button', attrs)
  },
})
const props = {
  day: '2026-12-06',
  today: '2026-12-06',
  events: [],
  comingUp: [],
  pending: false,
  upcomingPending: false,
  hue: () => ({ '--cal-h': 210 }),
}

describe('Calendar agenda', () => {
  it('offers New event only when a calendar accepts writes', async () => {
    const stubs = { UButton: Button, UIcon: true, USkeleton: true }
    const writable = mount(CalendarAgenda, { props, global: { stubs } })
    await writable.get('.cal-agenda-add').trigger('click')
    expect(writable.emitted('create')).toEqual([['2026-12-06']])
    const readOnly = mount(CalendarAgenda, { props: { ...props, canCreate: false }, global: { stubs } })
    expect(readOnly.find('.cal-agenda-add').exists()).toBe(false)
  })
})
