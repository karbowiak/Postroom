// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { computed, defineComponent, h, ref, watch } from 'vue'
import CalendarEventDialog from '../app/components/CalendarEventDialog.vue'
import ContactDialog from '../app/components/ContactDialog.vue'
import { useCalendarEditing } from '../app/composables/useCalendarEditing'
import { useContactCard, useContactEditing } from '../app/composables/useContactEditing'
import { accountQueries } from './helpers/queries'

afterEach(() => vi.unstubAllGlobals())

const collections = [
  { id: 1, name: 'First', accountId: 1, accountLabel: 'Work', isDefault: false },
  { id: 2, name: 'Default', accountId: 1, accountLabel: 'Work', isDefault: true },
]
const select = defineComponent({
  props: { modelValue: { type: Number, default: 0 } },
  setup: props => () => h('output', props.modelValue),
})
function fixture() {
  const getters = { computed, ref, watch, useCalendarEditing, useContactEditing, useContactCard }
  for (const [name, value] of Object.entries(getters)) vi.stubGlobal(name, value)
  const { plugins } = accountQueries({
    'calendar-list': collections.map(collection => ({ ...collection, writable: true, color: null })),
    'contacts-books': collections,
  })
  return {
    plugins,
    stubs: {
      PostroomModal: { template: '<div><slot name="body" /></div>' },
      USelect: select,
      UInput: true,
      UButton: true,
      UIcon: true,
    },
  }
}

it.each([{}, { calendarId: 1 }])('uses the default or the browsed calendar for a new event (%j)', props => {
  vi.stubGlobal('useToast', () => ({ add: vi.fn() }))
  const wrapper = mount(CalendarEventDialog, {
    props: { event: null, day: '2026-12-06', open: true, ...props },
    global: fixture(),
  })
  expect(wrapper.get('[aria-label="Calendar"]').text()).toBe(String(props.calendarId ?? 2))
  wrapper.unmount()
})

it.each([{}, { addressBookId: 1 }])(
  'uses the default or the browsed address book for a new contact (%j)',
  props => {
    vi.stubGlobal('useToast', () => ({ add: vi.fn() }))
    const wrapper = mount(ContactDialog, {
      props: { contactId: null, open: true, ...props },
      global: fixture(),
    })
    expect(wrapper.get('[aria-label="Address book"]').text()).toBe(String(props.addressBookId ?? 2))
    wrapper.unmount()
  },
)
