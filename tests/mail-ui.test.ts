// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import MailList from '../app/components/MailList.vue'
import MailMessageHeader from '../app/components/MailMessageHeader.vue'
import MailMessageBody from '../app/components/MailMessageBody.vue'
import type { MailSummary, MailTag } from '../shared/mail'
// The reader header looks up the sender's contact; no contact is found here.
vi.mock('../app/composables/useAccountQuery', () => ({ useAccountQuery: () => ({ data: ref(null) }) }))

const Checkbox = defineComponent({
  props: ['modelValue'],
  emits: ['update:modelValue'],
  setup(props, { emit, attrs }) {
    return () =>
      h(
        'button',
        {
          ...attrs,
          role: 'checkbox',
          'aria-checked': props.modelValue,
          onClick: () => emit('update:modelValue', !props.modelValue),
        },
        'Select',
      )
  },
})
const stubs = { UCheckbox: Checkbox, UIcon: true }
let wrapper: VueWrapper
afterEach(() => wrapper?.unmount())
const rows: MailSummary[] = [
  {
    id: 1,
    recipients: '',
    folder: 'INBOX',
    mailAccountId: null,
    sender: '"Alex" <alex@example.test>',
    subject: 'Your receipt',
    snippet: 'Order &amp; delivery',
    date: '2026-10-30T12:00:00Z',
    flags: [],
    tags: [],
    serverKeywords: [],
    attachments: [],
  },
  {
    id: 2,
    recipients: '',
    folder: 'INBOX',
    mailAccountId: null,
    sender: 'Taylor',
    subject: 'Project update',
    snippet: '<img src=x onerror=alert(1)>',
    date: '2026-10-29T12:00:00Z',
    flags: ['\\Seen'],
    tags: [],
    serverKeywords: [],
    attachments: [],
  },
]
function list() {
  wrapper = mount(MailList, {
    attachTo: document.body,
    props: { rows, selected: [], referenceTime: Date.parse('2026-10-30T22:00:00Z') },
    global: { stubs },
  })
  return wrapper
}
describe('Three-pane mail interaction', () => {
  it('shortens tracking-link display while preserving destinations and original text', async () => {
    const url = 'https://updates.example.test/click?tracking=' + 'a'.repeat(300)
    const text = `Hello\n\n\u2800\u200c\n\n${url}\n<img src="https://evil.example/pixel">`
    wrapper = mount(MailMessageBody, { props: { text }, global: { stubs } })
    const link = wrapper.find('a')
    expect(link.text()).toBe('updates.example.test/click')
    expect(link.attributes('href')).toBe(url)
    expect(link.attributes('rel')).toBe('noopener noreferrer')
    expect(wrapper.find('img').exists()).toBe(false)
    await wrapper.get('button').trigger('click')
    expect(wrapper.get('pre').text()).toBe(text)
  })
  it('hides system keywords such as $hasnoattachment in the reader header', () => {
    const message = { ...rows[0]!, serverKeywords: ['$hasnoattachment', '$Junk', 'Project-X'] }
    wrapper = mount(MailMessageHeader, { props: { message }, global: { stubs } })
    expect(wrapper.findAll('.server-keyword').map(chip => chip.text())).toEqual(['Project-X'])
    wrapper.unmount()
    wrapper = mount(MailMessageHeader, {
      props: { message: { ...message, serverKeywords: ['$hasnoattachment'] } },
      global: { stubs },
    })
    expect(wrapper.find('.server-keyword').exists()).toBe(false)
  })
  it('opens mail separately from bulk selection and shows unread/date states', async () => {
    list()
    expect(wrapper.findAll('.unread-dot')).toHaveLength(1)
    expect(wrapper.findAll('.received-label').map(time => time.text())).toEqual(['13:00', 'Yesterday'])
    // One line per date: the full date and time live in the tooltip, not a second line.
    expect(wrapper.findAll('.received-detail')).toHaveLength(0)
    expect(wrapper.get('time').attributes('title')).toContain('2026')
    await wrapper.findAll('[role=checkbox]')[0]!.trigger('click')
    expect(wrapper.emitted('select')).toEqual([[[1]]])
    expect(wrapper.emitted('read')).toBeUndefined()
    await wrapper.get('[data-message-id="2"]').trigger('click')
    expect(wrapper.emitted('read')).toEqual([[2]])
    expect(wrapper.find('img').exists()).toBe(false)
  })
  it('selects with Cmd/Ctrl+click, Shift+click ranges, Cmd/Ctrl+A and right-click targets', async () => {
    list()
    await wrapper.get('[data-message-id="2"]').trigger('click', { metaKey: true })
    expect(wrapper.emitted('select')?.at(-1)).toEqual([[2]])
    expect(wrapper.emitted('read')).toBeUndefined()
    await wrapper.setProps({ selected: [2] })
    await wrapper.get('[data-message-id="1"]').trigger('click', { shiftKey: true })
    expect(wrapper.emitted('select')?.at(-1)).toEqual([[2, 1]])
    await wrapper.setProps({ selected: [1, 2] })
    await wrapper.get('[data-message-id="1"]').trigger('click', { ctrlKey: true })
    expect(wrapper.emitted('select')?.at(-1)).toEqual([[2]])
    await wrapper.get('ul').trigger('keydown', { key: 'a', metaKey: true })
    expect(wrapper.emitted('select')?.at(-1)).toEqual([[1, 2]])
    // A right-click inside the selection targets all of it; outside, just that row.
    await wrapper.findAll('li')[0]!.trigger('contextmenu')
    expect(wrapper.emitted('context')?.at(-1)).toEqual([[1, 2]])
    await wrapper.setProps({ selected: [2] })
    await wrapper.findAll('li')[0]!.trigger('contextmenu')
    expect(wrapper.emitted('context')?.at(-1)).toEqual([[1]])
  })
  it('keeps drafts and outbox rows out of selection and dragging', async () => {
    wrapper = mount(MailList, {
      attachTo: document.body,
      props: { rows, selected: [], selectable: false, referenceTime: Date.parse('2026-10-30T22:00:00Z') },
      global: { stubs },
    })
    await wrapper.get('[data-message-id="1"]').trigger('click', { metaKey: true })
    expect(wrapper.emitted('select')).toBeUndefined()
    expect(wrapper.emitted('read')).toEqual([[1]])
    expect(wrapper.findAll('li')[0]!.attributes('draggable')).toBe('false')
  })
  it('opens adjacent messages from the keyboard while retaining focus in the list', async () => {
    list()
    await wrapper.get('[data-message-id="1"]').trigger('keydown', { key: 'ArrowDown' })
    await flushPromises()
    expect(wrapper.emitted('read')).toEqual([[2]])
    expect(document.activeElement).toBe(wrapper.get('[data-message-id="2"]').element)
    await wrapper.get('[data-message-id="2"]').trigger('keydown', { key: 'Home' })
    expect(wrapper.emitted('read')?.at(-1)).toEqual([1])
    await wrapper.get('[data-message-id="1"]').trigger('keydown', { key: 'ArrowDown', metaKey: true })
    expect(wrapper.emitted('read')).toHaveLength(2)
  })
  it('expands real message metadata and resets it when opening another message', async () => {
    const message = {
      ...rows[0]!,
      recipients: 'Michael <michael@example.test>',
      folder: 'Archive/2025',
      tags: [
        {
          id: 7,
          name: 'Newsletters',
          state: 'accepted',
          color: 'violet',
          source: 'manual',
          model: null,
          score: null,
          reason: null,
          bundle: true,
          updated_at: 0,
        },
        {
          id: 9,
          name: 'Finance',
          state: 'suggested',
          color: 'amber',
          score: 0.86,
          reason: 'A receipt.',
          source: 'ai',
          model: 'fixture',
          bundle: true,
          updated_at: 0,
        },
      ] satisfies MailTag[],
    }
    wrapper = mount(MailMessageHeader, { props: { message }, global: { stubs } })
    expect(wrapper.get('h1').text()).toBe('Your receipt')
    expect(wrapper.get('.reader-sender-email').text()).toBe('alex@example.test')
    expect(wrapper.get('.reader-header-topline .mail-tag').text()).toBe('Newsletters')
    await wrapper.get('[aria-label="Remove Newsletters"]').trigger('click')
    // Suggestions sit beside applied tags in the header, with their score and reason.
    const suggestion = wrapper.get('.reader-suggestion')
    expect(suggestion.text()).toContain('Finance')
    expect(suggestion.text()).toContain('86%')
    expect(suggestion.attributes('title')).toContain('A receipt.')
    await wrapper.get('[aria-label="Accept suggested tag Finance"]').trigger('click')
    await wrapper.get('[aria-label="Dismiss suggested tag Finance"]').trigger('click')
    expect(wrapper.emitted('review')).toEqual([
      [7, 'remove'],
      [9, 'accept'],
      [9, 'reject'],
    ])
    expect(wrapper.find('dl').exists()).toBe(false)
    await wrapper.get('button').trigger('click')
    expect(wrapper.get('button').attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('dl').text()).toContain('Archive/2025')
    expect(wrapper.get('dl').text()).toContain('alex@example.test')
    await wrapper.setProps({ message: { ...message, id: 2, subject: 'Another message' } })
    expect(wrapper.find('dl').exists()).toBe(false)
    expect(wrapper.get('h1').text()).toBe('Another message')
  })
})
