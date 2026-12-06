// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, ref, nextTick } from 'vue'
import ArchiveSearch from '../app/components/ArchiveSearch.vue'

// Keep the library-owned dialog/select primitives simple while exercising the real search component.
const Modal = defineComponent({
  props: { open: Boolean },
  emits: ['update:open'],
  setup(p, { slots, emit }) {
    return () =>
      h('div', [
        h('div', { onClick: () => emit('update:open', !p.open) }, slots.default?.()),
        p.open ? h('section', { role: 'dialog' }, slots.content?.()) : null,
      ])
  },
})
const Input = defineComponent({
  inheritAttrs: false,
  props: ['modelValue'],
  emits: ['update:modelValue'],
  setup(p, { attrs, emit, expose }) {
    const inputRef = ref<HTMLInputElement>()
    expose({ inputRef })
    return () =>
      h('input', {
        ...attrs,
        ref: inputRef,
        value: p.modelValue,
        onInput: (e: Event) => emit('update:modelValue', (e.target as HTMLInputElement).value),
      })
  },
})
const Tabs = defineComponent({
  props: ['modelValue', 'items'],
  emits: ['update:modelValue'],
  setup(p, { emit }) {
    return () =>
      h(
        'div',
        { role: 'tablist' },
        p.items.map((item: { value: string; label: string }) =>
          h(
            'button',
            {
              role: 'tab',
              'aria-selected': p.modelValue === item.value,
              onClick: () => emit('update:modelValue', item.value),
            },
            item.label,
          ),
        ),
      )
  },
})
const Select = defineComponent({
  props: ['modelValue', 'items'],
  emits: ['update:modelValue'],
  setup(p, { emit }) {
    return () =>
      h(
        'select',
        {
          value: p.modelValue,
          onChange: (e: Event) => emit('update:modelValue', (e.target as HTMLSelectElement).value),
        },
        p.items.map((item: { value: string | number; label: string }) =>
          h('option', { value: item.value }, item.label),
        ),
      )
  },
})
const Slot = defineComponent({
  setup(_, { slots }) {
    return () => h('span', slots.default?.())
  },
})
let wrapper: VueWrapper
const fetchMock = vi.fn()
/** Search requests carry a query; opening the spotlight also loads upcoming events. */
const searchCalls = () => fetchMock.mock.calls.filter(call => call[1]?.query?.query !== undefined)
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('$fetch', fetchMock)
  vi.stubGlobal('useRequestHeaders', () => ({}))
  vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
  fetchMock.mockReset()
  document.body.innerHTML = ''
})
afterEach(() => {
  wrapper?.unmount()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
function create(props: Record<string, unknown> = {}) {
  wrapper = mount(ArchiveSearch, {
    props: { view: 'mail', ...props },
    attachTo: document.body,
    global: {
      stubs: {
        PostroomModal: Modal,
        UInput: Input,
        UTabs: Tabs,
        USelect: Select,
        UKbd: Slot,
        UIcon: true,
        USkeleton: true,
        UButton: { template: '<button><slot /></button>' },
      },
    },
  })
  return wrapper
}
async function hotkey(mac = true) {
  const event = new KeyboardEvent('keydown', {
    key: 'k',
    metaKey: mac,
    ctrlKey: !mac,
    cancelable: true,
    bubbles: true,
  })
  window.dispatchEvent(event)
  await nextTick()
  await nextTick()
  return event
}
const mailRows = [
  { id: 11, subject: 'First invoice', sender: 'Alex <alex@example.test>', folder: 'INBOX' },
  { id: 22, subject: 'Second invoice', sender: 'Taylor <taylor@example.test>', folder: 'Archive' },
]
function response(url: string) {
  return url === '/api/mail'
    ? { total: 2, messages: mailRows, warnings: [] }
    : url === '/api/contacts'
      ? { total: 0, contacts: [] }
      : { total: 0, events: [], warnings: [] }
}

describe('Spotlight search behavior', () => {
  it('opens from both platform shortcuts, focuses the input, and closes from the shortcut', async () => {
    create()
    expect((await hotkey()).defaultPrevented).toBe(true)
    expect(wrapper.find('[role=dialog]').exists()).toBe(true)
    expect(document.activeElement).toBe(wrapper.get('input').element)
    await hotkey(false)
    expect(wrapper.find('[role=dialog]').exists()).toBe(false)
    expect(searchCalls()).toHaveLength(0)
  })
  it('debounces local searches and opens the keyboard-selected mail', async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(response(url)))
    create()
    await hotkey()
    await wrapper.get('input').setValue('invoice')
    await vi.advanceTimersByTimeAsync(449)
    expect(searchCalls()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    await flushPromises()
    expect(searchCalls().map(call => call[0])).toEqual(['/api/mail', '/api/contacts', '/api/calendar'])
    expect(searchCalls()[0]![1].query.mode).toBe('hybrid')
    expect(wrapper.findAll('[role=option]')).toHaveLength(2)
    await wrapper.get('input').trigger('keydown', { key: 'ArrowDown' })
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('navigate')?.[0]).toEqual([{ view: 'mail', id: 22, folder: 'Archive' }])
    expect(wrapper.find('[role=dialog]').exists()).toBe(false)
  })
  it('narrows mail to one account and names the account of mixed results', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/api/mail'
          ? {
              total: 2,
              messages: [
                { ...mailRows[0], mailAccountId: 1 },
                { ...mailRows[1], mailAccountId: 2 },
              ],
              warnings: [],
            }
          : response(url),
      ),
    )
    create({
      mailAccounts: [
        { id: 1, label: 'Personal', email: 'me@home.test' },
        { id: 2, label: '', email: 'me@work.test' },
      ],
    })
    await hotkey()
    await wrapper.get('input').setValue('invoice')
    await vi.advanceTimersByTimeAsync(450)
    await flushPromises()
    expect(searchCalls()[0]![1].query.mailAccountId).toBeUndefined()
    expect(wrapper.findAll('[role=option]').map(option => option.text())).toEqual([
      expect.stringContaining('Alex · Personal'),
      expect.stringContaining('Taylor · me@work.test'),
    ])
    const account = wrapper.get('select[aria-label="Mail account"]')
    expect(account.findAll('option').map(option => option.text())).toEqual([
      'All accounts',
      'Personal',
      'me@work.test',
    ])
    await account.setValue('2')
    await vi.advanceTimersByTimeAsync(450)
    await flushPromises()
    expect(searchCalls().at(-3)![1].query.mailAccountId).toBe('2')
  })
  it('discards late responses after the query changes', async () => {
    let resolveOld!: (value: unknown) => void
    fetchMock.mockImplementation((_url: string, options: { query: { query?: string } }) =>
      options.query.query === 'old'
        ? new Promise(resolve => {
            resolveOld = resolve
          })
        : Promise.resolve({ total: 1, messages: [{ ...mailRows[0], subject: 'New result' }], warnings: [] }),
    )
    create()
    await hotkey()
    await wrapper.findAll('[role=tab]')[1]!.trigger('click')
    await wrapper.get('input').setValue('old')
    await vi.advanceTimersByTimeAsync(450)
    const oldSignal = searchCalls().find(call => call[1].query.query === 'old')![1].signal as AbortSignal
    await wrapper.get('input').setValue('new')
    await vi.advanceTimersByTimeAsync(450)
    await flushPromises()
    expect(oldSignal.aborted).toBe(true)
    resolveOld({ total: 1, messages: [{ ...mailRows[0], subject: 'Old result' }], warnings: [] })
    await flushPromises()
    expect(wrapper.text()).toContain('New result')
    expect(wrapper.text()).not.toContain('Old result')
  })
  it('moves focus and selection through the category tablist with the arrow and boundary keys', async () => {
    create()
    await hotkey()
    const tabs = wrapper.findAll('[role=tab]')
    expect(tabs.map(tab => tab.attributes('tabindex'))).toEqual(['0', '-1', '-1', '-1'])
    await tabs[0]!.trigger('keydown', { key: 'ArrowRight' })
    expect(tabs[1]!.attributes('aria-selected')).toBe('true')
    await tabs[1]!.trigger('keydown', { key: 'End' })
    expect(tabs[3]!.attributes('tabindex')).toBe('0')
    expect(wrapper.get('[role=tabpanel]').attributes('aria-labelledby')).toBe(tabs[3]!.attributes('id'))
    await tabs[3]!.trigger('keydown', { key: 'Home' })
    expect(tabs[0]!.attributes('tabindex')).toBe('0')
  })
  it('cycles categories with Tab and highlights matching words', async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(response(url)))
    create()
    await hotkey()
    await wrapper.get('input').trigger('keydown', { key: 'Tab' })
    expect(wrapper.findAll('[role=tab]')[1]!.attributes('aria-selected')).toBe('true')
    await wrapper.get('input').trigger('keydown', { key: 'Tab', shiftKey: true })
    expect(wrapper.findAll('[role=tab]')[0]!.attributes('aria-selected')).toBe('true')
    await wrapper.get('input').setValue('invoice')
    await vi.advanceTimersByTimeAsync(450)
    await flushPromises()
    expect(wrapper.findAll('[role=option] mark').map(mark => mark.text())).toEqual(['invoice', 'invoice'])
  })
  it('remembers chosen searches and offers them before typing', async () => {
    localStorage.clear()
    fetchMock.mockImplementation((url: string) => Promise.resolve(response(url)))
    create()
    await hotkey()
    await wrapper.get('input').setValue('invoice')
    await vi.advanceTimersByTimeAsync(450)
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    await hotkey()
    await wrapper.get('input').setValue('')
    expect(wrapper.find('.spotlight-recent').text()).toContain('invoice')
  })

  it('moves a highlighted quick action with the arrow keys and opens it with Enter', async () => {
    const navigate = vi.fn()
    vi.stubGlobal('navigateTo', navigate)
    create()
    await hotkey()
    const input = wrapper.find('input')
    const tiles = () => wrapper.findAll('.spotlight-actions button')
    expect(tiles()[0]!.classes()).toContain('active')
    await input.trigger('keydown', { key: 'ArrowRight' })
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(tiles()[5]!.classes()).toContain('active')
    await input.trigger('keydown', { key: 'ArrowLeft' })
    await input.trigger('keydown', { key: 'ArrowUp' })
    expect(tiles()[0]!.classes()).toContain('active')
    await input.trigger('keydown', { key: 'ArrowRight' })
    await wrapper.find('form').trigger('submit')
    expect(navigate).toHaveBeenCalledWith('/mail/all')
  })
})
